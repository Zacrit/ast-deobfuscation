// 花指令字符串 / 属性引用还原（第一步）
const types = require('@babel/types');
const generate = require('@babel/generator').default;
const logger = require('../utils/logger');

// 函数值里允许出现的全局标识符（其余未绑定标识符一律视为自由变量，放弃内联）
const SAFE_GLOBALS = new Set([
  'undefined', 'NaN', 'Infinity', 'Math', 'Number', 'String', 'Boolean', 'Object', 'Array',
  'RegExp', 'JSON', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'Date', 'Error', 'TypeError', 'RangeError',
  'SyntaxError', 'ReferenceError', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'Promise',
  'BigInt', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'console',
]);

// 每个 Program 一份缓存：binding -> Map(key -> { ok, kind, rawNode })
let objectInfoCache = new WeakMap();

function getPropKey(propPath) {
  const node = propPath.node;
  if (!propPath.isObjectProperty()) return null;
  if (!node.computed) {
    if (types.isIdentifier(node.key)) return node.key.name;
    if (types.isStringLiteral(node.key) || types.isNumericLiteral(node.key)) return String(node.key.value);
    return null;
  }
  if (types.isStringLiteral(node.key) || types.isNumericLiteral(node.key)) return String(node.key.value);
  return null;
}

// 从当前节点往上找，判断它是否处在「写入位置」（赋值左值、自增、delete、for-in/of 左值、解构目标）
function isWriteTarget(path) {
  let cur = path;
  while (cur && cur.parentPath) {
    const parent = cur.parentPath;
    if (parent.isMemberExpression() && cur.key === 'object') { cur = parent; continue; }
    if (typeof parent.isOptionalMemberExpression === 'function' && parent.isOptionalMemberExpression() && cur.key === 'object') {
      cur = parent;
      continue;
    }
    if (typeof parent.isTSNonNullExpression === 'function' && parent.isTSNonNullExpression()) { cur = parent; continue; }
    if (parent.isObjectProperty() && cur.key === 'value') { cur = parent; continue; }
    if (parent.isArrayPattern() || parent.isObjectPattern() || parent.isRestElement() || parent.isAssignmentPattern()) {
      cur = parent;
      continue;
    }
    if (parent.isAssignmentExpression()) return cur.key === 'left';
    if (parent.isUpdateExpression()) return true;
    if (parent.isUnaryExpression({ operator: 'delete' })) return true;
    if ((parent.isForInStatement() || parent.isForOfStatement()) && cur.key === 'left') return true;
    return false;
  }
  return false;
}

// 函数值是否自包含：不依赖 this / arguments / super / new.target，且不引用外层局部变量
function isSelfContainedFunction(fnPath) {
  const fnScope = fnPath.scope;
  let ok = true;
  fnPath.traverse({
    ThisExpression() { ok = false; },
    Super() { ok = false; },
    MetaProperty() { ok = false; },
    ReferencedIdentifier(p) {
      if (!ok) return;
      const name = p.node.name;
      if (name === 'arguments') { ok = false; return; }
      const binding = p.scope.getBinding(name);
      if (!binding) {
        if (!SAFE_GLOBALS.has(name)) ok = false;
        return;
      }
      // 绑定必须来自函数内部（参数或局部变量）；来自外层的一律视为自由变量
      let s = binding.scope;
      let inside = false;
      while (s) {
        if (s === fnScope) { inside = true; break; }
        s = s.parent;
      }
      if (!inside) ok = false;
    },
  });
  return ok;
}

function analyzeValue(valuePath) {
  const node = valuePath.node;
  // 1) 原始字面量：任意纯读位置都可替换（值不可变，无共享状态问题）
  if (
    types.isStringLiteral(node) ||
    types.isNumericLiteral(node) ||
    types.isBooleanLiteral(node) ||
    types.isNullLiteral(node)
  ) {
    return { ok: true, kind: 'primitive', rawNode: node };
  }
  // 2) 函数表达式：只有无 this / 无自由变量时才可克隆（克隆每次得到新函数对象，
  //    因此调用点只允许直接作为 CallExpression 的 callee，避免函数身份比较 / new 调用歧义）
  if (valuePath.isFunctionExpression() || valuePath.isArrowFunctionExpression()) {
    if (node.async || node.generator) return { ok: false };
    if (!isSelfContainedFunction(valuePath)) return { ok: false };
    return { ok: true, kind: 'function', rawNode: node };
  }
  // 3) 对象 / 数组 / new / 正则等：克隆会产生新实例，共享状态与身份语义会变，放弃
  return { ok: false };
}

function buildObjectInfo(binding) {
  if (!binding || binding.constantViolations.length !== 0) return null;
  if (!binding.path.isVariableDeclarator()) return null;
  const initPath = binding.path.get('init');
  if (!initPath || !initPath.isObjectExpression()) return null;

  // 对象本身不能被整体使用（传参/返回/赋给别的变量），否则可能被外部改写
  for (const refPath of binding.referencePaths) {
    if (refPath.removed) continue;
    const parent = refPath.parentPath;
    if (!parent.isMemberExpression() || refPath.key !== 'object') return null;
    if (isWriteTarget(parent)) return null; // 存在 obj.x = ... 之类的写入，整个对象都不还原
  }

  const map = new Map();
  for (const propPath of initPath.get('properties')) {
    if (!propPath.isObjectProperty()) return null; // 含展开 / 方法就不动
    const key = getPropKey(propPath);
    if (key == null) return null;
    // 重复键：后写覆盖前写，保持与对象字面量一致的取值
    map.set(key, analyzeValue(propPath.get('value')));
  }
  return map;
}

/**
 * 花指令属性还原：
 * 把 `obj.属性` / `obj['属性']` 这种间接引用，替换成对象字面量里对应的值。
 * 只替换「安全」的属性：原始字面量，或自包含且直接作为调用目标的函数。
 * 函数会克隆成 FunctionExpression，后续由 restoreFlowerFunc 内联。
 */
const restoreFlowerString = {
  Program: {
    enter() {
      objectInfoCache = new WeakMap();
    },
  },

  'MemberExpression|OptionalMemberExpression'(path) {
    const objectPath = path.get('object');
    if (!objectPath.isIdentifier()) return;

    const binding = objectPath.scope.getBinding(objectPath.node.name);
    if (!binding) return;

    let info = objectInfoCache.get(binding);
    if (info === undefined) {
      info = buildObjectInfo(binding);
      objectInfoCache.set(binding, info);
    }
    if (!info) return;

    const propertyPath = path.get('property');
    const keyNode = propertyPath.node;
    let key = null;
    if (path.node.computed) {
      if (types.isStringLiteral(keyNode) || types.isNumericLiteral(keyNode)) key = String(keyNode.value);
    } else if (types.isIdentifier(keyNode)) {
      key = keyNode.name;
    } else if (types.isStringLiteral(keyNode)) {
      key = keyNode.value;
    }
    if (key == null) return;

    const entry = info.get(key);
    if (!entry || !entry.ok) return;

    // 赋值左值、自增、delete、解构/for-in 左值都不替换
    if (isWriteTarget(path)) return;

    // 函数值只允许直接作为调用目标
    if (entry.kind === 'function') {
      const parent = path.parentPath;
      if (!(parent.isCallExpression() && path.key === 'callee')) return;
    }

    // 按需 clone，避免大函数体在每个引用处重复深拷贝（预克隆）
    const replacement = types.cloneNode(entry.rawNode, true);
    logger.log('花指令字符串还原---', path.toString(), '--->', generate(replacement).code);
    path.replaceWith(replacement);
  },
};

module.exports = restoreFlowerString;