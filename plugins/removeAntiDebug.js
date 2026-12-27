// 清理 jsjiami.com.v5 反调试 / 版本检测壳
//
// 混淆产物尾部通常带有四段非业务代码：
//   1. 自校验 / 禁 console / 版本号检测 IIFE（body 内含 "jsjiami.com.v5" 等标记）
//   2. debugger 死循环保护函数（debugger + while(true) + 自递归）
//   3. setInterval / setTimeout 定时调用上述保护函数
//   4. encode_version 版本号声明 / 赋值
// 清洗后的代码经过格式化、去转义，会破坏这些壳依赖的原始 toString() 自检，
// 直接执行会进入互递归导致栈溢出，因此这里按结构签名整段移除。
const types = require('@babel/types');
const logger = require('../utils/logger');

function walk(node, enter) {
  if (!node || typeof node.type !== 'string') return false;
  if (enter(node) === true) return true;
  const keys = types.VISITOR_KEYS[node.type] || [];
  for (const key of keys) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && walk(c, enter)) return true;
      }
    } else if (child && walk(child, enter)) {
      return true;
    }
  }
  return false;
}

function some(node, pred) {
  let found = false;
  walk(node, (n) => {
    if (pred(n)) {
      found = true;
      return true;
    }
    return false;
  });
  return found;
}

function isJsJiamiString(node) {
  return types.isStringLiteral(node) && /jsjiami\.com/i.test(node.value);
}

function referencesAnyName(node, names) {
  if (!names || names.size === 0) return false;
  return some(node, (n) => types.isIdentifier(n) && names.has(n.name));
}

// 版本检测 / 自校验 / 禁 console 壳 IIFE
function isVersionShellIIFE(node) {
  if (!types.isExpressionStatement(node)) return false;
  const expr = node.expression;
  if (!types.isCallExpression(expr)) return false;
  const callee = expr.callee;
  if (!types.isFunctionExpression(callee) && !types.isArrowFunctionExpression(callee)) return false;
  const body = callee.body;
  if (
    some(
      body,
      (n) => types.isStringLiteral(n) && (/jsjiami\.com/i.test(n.value) || /删除版本号/.test(n.value))
    )
  ) {
    return true;
  }
  // 版本号变量被提前删掉时仍可依据 encode_version 引用 + RegExp / 版本提示文案识别
  if (!referencesAnyName(body, new Set(['encode_version']))) return false;
  return (
    some(body, (n) => types.isNewExpression(n) && types.isIdentifier(n.callee) && n.callee.name === 'RegExp') ||
    some(body, (n) => types.isStringLiteral(n) && /删除版本号/.test(n.value))
  );
}

function isInfiniteLoop(node) {
  if (types.isWhileStatement(node)) {
    return types.isBooleanLiteral(node.test) && node.test.value === true;
  }
  if (types.isForStatement(node)) {
    return !node.test || (types.isBooleanLiteral(node.test) && node.test.value === true);
  }
  return false;
}

// debugger 死循环保护函数（debugger + 死循环 + 自递归调用）
function isDebugProtectionFunction(node) {
  if (!types.isFunctionDeclaration(node) || !node.id) return false;
  const body = node.body;
  if (!some(body, (n) => types.isDebuggerStatement(n))) return false;
  if (!some(body, isInfiniteLoop)) return false;
  const fnNames = new Set([node.id.name]);
  some(body, (n) => {
    if (types.isFunctionDeclaration(n) && n.id) fnNames.add(n.id.name);
    if (
      types.isVariableDeclarator(n) &&
      types.isIdentifier(n.id) &&
      (types.isFunctionExpression(n.init) || types.isArrowFunctionExpression(n.init))
    ) {
      fnNames.add(n.id.name);
    }
    return false;
  });
  return some(body, (n) => types.isCallExpression(n) && types.isIdentifier(n.callee) && fnNames.has(n.callee.name));
}

function calleeName(call) {
  const c = call.callee;
  if (types.isIdentifier(c)) return c.name;
  if (types.isMemberExpression(c)) {
    if (!c.computed && types.isIdentifier(c.property)) return c.property.name;
    if (c.computed && types.isStringLiteral(c.property)) return c.property.value;
  }
  return null;
}

// 定时调用 debug 保护函数的 setInterval / setTimeout
function isDebugTimerStatement(node, debugNames) {
  if (!types.isExpressionStatement(node)) return false;
  const expr = node.expression;
  if (!types.isCallExpression(expr)) return false;
  const name = calleeName(expr);
  if (name !== 'setInterval' && name !== 'setTimeout') return false;
  const arg = expr.arguments[0];
  if (!arg) return false;
  if (types.isIdentifier(arg)) return debugNames.has(arg.name);
  return referencesAnyName(arg, debugNames);
}

function isEncodeVersionIdentifier(node) {
  return types.isIdentifier(node) && node.name === 'encode_version';
}

function isVersionMember(node) {
  if (!types.isMemberExpression(node)) return false;
  if (!node.computed && types.isIdentifier(node.property) && node.property.name === 'encode_version') return true;
  return node.computed && types.isStringLiteral(node.property) && node.property.value === 'encode_version';
}

function isVersionMarkerExpression(node) {
  if (!types.isExpressionStatement(node)) return false;
  const expr = node.expression;
  if (!types.isAssignmentExpression(expr) || expr.operator !== '=') return false;
  const target = expr.left;
  const isVersionTarget = isEncodeVersionIdentifier(target) || isVersionMember(target);
  return isVersionTarget && isJsJiamiString(expr.right);
}

function stripVersionDeclarators(path) {
  const decl = path.node;
  const kept = decl.declarations.filter((d) => !(isEncodeVersionIdentifier(d.id) && isJsJiamiString(d.init)));
  if (kept.length === decl.declarations.length) return false;
  decl.declarations = kept;
  return true;
}

const removeAntiDebug = {
  Program: {
    exit(path) {
      const bodyPaths = path.get('body');
      const debugNames = new Set();
      for (const p of bodyPaths) {
        if (p.isFunctionDeclaration() && isDebugProtectionFunction(p.node)) {
          debugNames.add(p.node.id.name);
        }
      }

      // 逆序删除，避免数组下标位移导致误删兄弟节点
      for (let i = bodyPaths.length - 1; i >= 0; i--) {
        const p = bodyPaths[i];
        if (p.removed) continue;
        const node = p.node;

        if (isVersionShellIIFE(node)) {
          logger.log('移除反调试壳 IIFE');
          p.remove();
          continue;
        }
        if (p.isFunctionDeclaration() && isDebugProtectionFunction(node)) {
          logger.log('移除反调试 debugger 函数---', node.id.name);
          p.remove();
          continue;
        }
        if (isDebugTimerStatement(node, debugNames)) {
          logger.log('移除反调试定时器');
          p.remove();
          continue;
        }
        if (isVersionMarkerExpression(node)) {
          logger.log('移除反调试版本号赋值');
          p.remove();
          continue;
        }
        if (p.isVariableDeclaration() && stripVersionDeclarators(p)) {
          logger.log('移除反调试版本号声明');
          if (p.node.declarations.length === 0) p.remove();
          continue;
        }
        if (p.isEmptyStatement()) {
          p.remove();
        }
      }
    },
  },
};

module.exports = removeAntiDebug;
