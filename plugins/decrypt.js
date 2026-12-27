// 字符串解密器提取：从混淆代码的 AST 里找出「字符串数组 + 轮转次数 + 解密函数」，
// 只把这三段放进 vm 沙箱求值，拿到 decrypt(index, key) 函数，不执行混淆文件里的其他代码。
const vm = require('vm');
const generate = require('@babel/generator').default;
const types = require('@babel/types');

// 单次解密调用/初始化求值的超时时间。混淆器会在解密函数首次调用时插入反调试死循环，
// 非原始排版（例如被格式化过）会触发它，必须用 vm 超时兜底，不能让整个解混淆卡死。
const SETUP_TIMEOUT_MS = 3000;
const CALL_TIMEOUT_MS = 500;

// 递归收集节点里出现的所有标识符名
function collectIdentifierNames(node) {
  const names = new Set();
  (function walk(n) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return;
    if (n.type === 'Identifier') names.add(n.name);
    for (const key of Object.keys(n)) {
      if (['loc', 'start', 'end', 'extra', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)) continue;
      const v = n[key];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  })(node);
  return names;
}

// 统计「两个参数都是字面量」的调用次数，用来定位真正的解密函数
function countLiteralTwoArgCalls(programPath) {
  const counts = new Map();
  programPath.traverse({
    CallExpression(p) {
      const callee = p.node.callee;
      if (!types.isIdentifier(callee)) return;
      const args = p.node.arguments;
      if (args.length !== 2) return;
      if (!args.every((a) => types.isStringLiteral(a) || types.isNumericLiteral(a))) return;
      counts.set(callee.name, (counts.get(callee.name) || 0) + 1);
    },
  });
  return counts;
}

/**
 * 从 Program 路径里提取解密函数。
 * 返回 { name, decrypt, chosenDeclPath, chosenStmtPath, arrayDeclPath, arrayStmtPath, rotationStmtPath }，失败返回 null。
 */
function createDecryptor(programPath) {
  // 1) 顶层 `var name = function (...) { ... }` 候选
  const fnCandidates = [];
  for (const stmtPath of programPath.get('body')) {
    if (!stmtPath.isVariableDeclaration()) continue;
    for (const declPath of stmtPath.get('declarations')) {
      const { id, init } = declPath.node;
      if (types.isIdentifier(id) && types.isFunctionExpression(init)) {
        fnCandidates.push({ name: id.name, fnNode: init, declPath, stmtPath });
      }
    }
  }
  if (!fnCandidates.length) return null;

  const callCounts = countLiteralTwoArgCalls(programPath);
  fnCandidates.sort((a, b) => (callCounts.get(b.name) || 0) - (callCounts.get(a.name) || 0));
  const chosen = fnCandidates[0];
  if (!callCounts.get(chosen.name)) return null;

  // 2) 解密函数体内引用的顶层字符串数组
  const usedNames = collectIdentifierNames(chosen.fnNode);
  let arrayDecl = null;
  for (const stmtPath of programPath.get('body')) {
    if (!stmtPath.isVariableDeclaration()) continue;
    for (const declPath of stmtPath.get('declarations')) {
      const { id, init } = declPath.node;
      if (!types.isIdentifier(id) || !usedNames.has(id.name)) continue;
      if (!types.isArrayExpression(init) || !init.elements.length) continue;
      if (!init.elements.every((e) => types.isStringLiteral(e))) continue;
      arrayDecl = { name: id.name, node: init, declPath, stmtPath };
      break;
    }
    if (arrayDecl) break;
  }
  if (!arrayDecl) return null;

  // 3) 轮转调用：(function (arr, n) { ... })(ARR, 292)
  let rotationStmtPath = null;
  let rotations = 0;
  for (const stmtPath of programPath.get('body')) {
    if (!stmtPath.isExpressionStatement()) continue;
    const expr = stmtPath.node.expression;
    if (!types.isCallExpression(expr) || !types.isFunctionExpression(expr.callee)) continue;
    const args = expr.arguments;
    if (args.length < 2) continue;
    if (!types.isIdentifier(args[0], { name: arrayDecl.name })) continue;
    if (!types.isNumericLiteral(args[1])) continue;
    rotationStmtPath = stmtPath;
    rotations = args[1].value;
    break;
  }

  // 4) 沙箱求值：只放数组 + 解密函数。
  //    不直接执行轮转 IIFE，因为它内部的反调试分支在非原始排版下会死循环；
  //    这里按它的效果手动轮转数组，并提前把 once 置 true 跳过反调试分支。
  //
  //    有些变体（例如 `$b['aHzLrY']` / `$b['MnlAmT']` 标记的版本）在解密函数首次调用时
  //    用 Function.prototype.toString 做格式自校验，要求函数源码是单行紧凑格式
  //    （jsjiami 原始产物即压缩单行）。这里用 compact 方式生成沙箱源码，让嵌套的
  //    `function(){return'newState';}` 保持单行，自校验在原生 RegExp 下真实通过。
  //    不再覆盖 RegExp.prototype.test 来强行改分支——那可能在别的样本里把真实业务
  //    逻辑带进错误分支。每次调用仍用 vm 超时兜底；若仍超时，由 decryptString 标记
  //    broken 并保留脚手架，而不是猜一个结果。
  const COMPACT_GENERATE = { compact: true, comments: false };
  function buildRunner() {
    const sandboxCode = [
      `var ${arrayDecl.name} = ${generate(arrayDecl.node, COMPACT_GENERATE).code};`,
      `for (var __rot = 0; __rot < ${rotations}; __rot++) ${arrayDecl.name}.push(${arrayDecl.name}.shift());`,
      `var ${chosen.name} = ${generate(chosen.fnNode, COMPACT_GENERATE).code};`,
      `${chosen.name}['once'] = true;`,
      `var __safeDecrypt = function (index, key) { return ${chosen.name}(index, key); };`,
      '__safeDecrypt;',
    ]
      .filter(Boolean)
      .join('\n');
    const sandbox = vm.createContext({});
    const safeDecrypt = vm.runInContext(sandboxCode, sandbox, { timeout: SETUP_TIMEOUT_MS });
    if (typeof safeDecrypt !== 'function') return null;
    return {
      call(index, key) {
        const code = `__safeDecrypt(${JSON.stringify(index)}, ${JSON.stringify(key)})`;
        return vm.runInContext(code, sandbox, { timeout: CALL_TIMEOUT_MS });
      },
    };
  }

  const runner = buildRunner();
  if (!runner) return null;
  const decrypt = function (index, key) {
    return runner.call(index, key);
  };

  return {
    name: chosen.name,
    decrypt,
    chosenDeclPath: chosen.declPath,
    chosenStmtPath: chosen.stmtPath,
    arrayDeclPath: arrayDecl.declPath,
    arrayStmtPath: arrayDecl.stmtPath,
    rotationStmtPath,
  };
}

module.exports = { createDecryptor };
