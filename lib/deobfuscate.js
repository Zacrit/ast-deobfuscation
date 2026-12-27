// lib/deobfuscate.js —— 解混淆核心流程（CLI 与桌面 UI 共用）
const vm = require('vm');
const parser = require('@babel/parser');
const traverse = require('@babel/traverse').default;
const generate = require('@babel/generator').default;
const types = require('@babel/types');
const logger = require('../utils/logger');

const { constantFold } = require('../plugins/constantFold');
const simplifyLiteral = require('../plugins/simplifyLiteral');
const mergeMemberAssignments = require('../plugins/mergeMemberAssignments');
const restoreFlowerString = require('../plugins/restoreFlowerString');
const restoreAlias = require('../plugins/restoreAlias');
const decryptString = require('../plugins/decryptString');
const restoreFlowerFunc = require('../plugins/restoreFlowerFunc');
const restoreFlowerFuncSpecial = require('../plugins/restoreFlowerFuncSpecial');
const restoreControlFlow = require('../plugins/restoreControlFlow');
const { eliminateDeadCode } = require('../plugins/removeDeadCode');
const removeAntiDebug = require('../plugins/removeAntiDebug');

function genOptions() {
  return { comments: false, jsescOption: { minimal: true } };
}

// 大量节点替换后，缓存的 scope / binding 会过期：重新 crawl 一遍
function refreshBinding(ast) {
  traverse(ast, { Program(p) { p.scope.crawl(); } });
}

// 重新生成并解析一遍 AST：清掉 Babel 在大量 replaceWith 之后残留的过期路径缓存/绑定
function reparse(ast) {
  const code = generate(ast, genOptions()).code;
  return parser.parse(code, { sourceType: 'script' });
}

// 可读性整理：把语句位置上的逗号表达式 a = 1, b = 2 拆成多条独立语句。
// 只拆分 ExpressionStatement，不动 return / for / 条件表达式内部的 SequenceExpression。
function expandSequenceStatements(ast) {
  traverse(ast, {
    ExpressionStatement(path) {
      if (path.removed) return;
      const expr = path.node.expression;
      if (!types.isSequenceExpression(expr) || expr.expressions.length < 2) return;
      const statements = expr.expressions.map((e) => types.expressionStatement(e));
      const parent = path.parentPath;
      if (parent.isBlockStatement() || parent.isProgram() || parent.isSwitchCase()) {
        path.replaceWithMultiple(statements);
      } else {
        // if (x) a = 1, b = 2; / for (;;) a = 1, b = 2; 等无花括号位置用块包起来
        path.replaceWith(types.blockStatement(statements));
      }
    },
  });
}

// 从控制台直接复制字符串时，拿到的可能是「带外层引号的字符串字面量」（例如
// `"var $a=['\\x46...']"`）：双反斜杠和转义换行都不是真实源码。这里识别并反转义。
// 只接受整体恰好是一个字符串字面量（或再套一层）的输入，不执行任何代码。
function unwrapStringLiteral(text) {
  let current = text;
  let changed = false;
  for (let depth = 0; depth < 3; depth++) {
    let expr;
    try {
      // 用表达式解析，Babel 才会正确反转义字符串字面量（parse 会把顶层字符串当成 raw 指令）
      expr = parser.parseExpression(current.replace(/;+\s*$/, ''), { sourceType: 'script' });
    } catch {
      break;
    }
    let inner = null;
    if (types.isStringLiteral(expr)) inner = expr.value;
    else if (types.isTemplateLiteral(expr) && expr.expressions.length === 0) inner = expr.quasis[0].value.cooked;
    if (typeof inner !== 'string' || !inner.trim() || inner === current) break;
    // 内层必须看起来是真正的 JS 代码，避免把普通字符串/报错信息误当代码
    try {
      parser.parse(inner, { sourceType: 'script' });
    } catch {
      break;
    }
    current = inner;
    changed = true;
  }
  return changed ? current.trim() : text;
}

function normalizeSource(source) {
  const trimmed = source.replace(/^\uFEFF/, '').trim();
  const unwrapped = unwrapStringLiteral(trimmed);
  if (unwrapped !== trimmed) {
    logger.info('检测到输入是带引号的字符串字面量（常见于直接复制控制台输出），已自动去掉外层引号并反转义');
  }
  return unwrapped;
}

/**
 * 执行一个阶段：最多 loop 轮，连续没有产生任何变换就提前结束。
 * onStage 在每阶段结束时回调一次 { label, passes, changes, ms }。
 */
function runStage(label, ast, fn, options = {}) {
  const maxPasses = options.loop || 1;
  const t0 = process.hrtime.bigint();
  let passes = 0;
  let changes = 0;
  for (let i = 0; i < maxPasses; i++) {
    const before = logger.getCount();
    fn(ast);
    const delta = logger.getCount() - before;
    changes += delta;
    passes++;
    if (delta === 0) break;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  logger.info(`[stage] ${label}: ${passes} pass(es), ${changes} change(s), ${ms.toFixed(1)} ms`);
  if (typeof options.onStage === 'function') {
    options.onStage({ label, passes, changes, ms: Math.round(ms * 10) / 10 });
  }
  return changes;
}

/**
 * 还原一段 jsjiami 混淆代码。
 * @param {string} source 混淆源码
 * @param {{verbose?: boolean, onStage?: Function, filename?: string}} [options]
 * @returns {{code: string, elapsedMs: number, stages: Array<{label:string,passes:number,changes:number,ms:number}>}}
 */
function deobfuscate(source, options = {}) {
  if (typeof source !== 'string') throw new TypeError('源码必须是字符串');
  if (!source.trim()) throw new Error('源码为空');
  source = normalizeSource(source);
  const verbose = !!options.verbose;
  const prevVerbose = logger.isVerbose();
  const prevCount = logger.getCount();
  if (verbose) logger.setVerbose(true);

  const t0 = process.hrtime.bigint();
  const stages = [];
  const onStage = (info) => {
    stages.push(info);
    if (typeof options.onStage === 'function') options.onStage(info);
  };
  const stage = (label, ast, fn, opt = {}) =>
    runStage(label, ast, fn, Object.assign({}, opt, { onStage }));

  try {
    let ast = parser.parse(source, { sourceType: 'script' });

    // ① 预处理：成员变量合并
    stage('1. mergeMemberAssignments', ast, (a) => traverse(a, mergeMemberAssignments));
    refreshBinding(ast);

    // ② 常量折叠 + 进制 / Unicode 规范化
    stage('2a. constantFold', ast, (a) => traverse(a, constantFold), { loop: 3 });
    stage('2b. simplifyLiteral', ast, (a) => traverse(a, simplifyLiteral));
    refreshBinding(ast);

    // ③ 花指令第一步：对象属性引用 → 字面量 / 函数字面量
    stage('3. restoreFlowerString', ast, (a) => traverse(a, restoreFlowerString), { loop: 5 });

    // ④ 标识符别名还原
    stage('4. restoreAlias', ast, (a) => traverse(a, restoreAlias), { loop: 10 });
    refreshBinding(ast);

    // ⑤ 字符串解密
    stage('5. decryptString', ast, (a) => traverse(a, decryptString));
    refreshBinding(ast);

    // ⑥ 解密后再折叠、再还原一次花指令属性
    stage('6a. constantFold', ast, (a) => traverse(a, constantFold), { loop: 3 });
    stage('6b. restoreFlowerString', ast, (a) => traverse(a, restoreFlowerString), { loop: 5 });

    // ⑦ 花指令函数还原（常规壳）+ 常量折叠
    stage('7. restoreFlowerFunc', ast, (a) => {
      traverse(a, restoreFlowerFunc);
      traverse(a, constantFold);
    }, { loop: 8 });
    refreshBinding(ast);

    // ⑧ 控制流平坦化还原（先重新解析，确保作用域缓存干净）
    ast = reparse(ast);
    stage('8. restoreControlFlow', ast, (a) => traverse(a, restoreControlFlow), { loop: 3 });
    refreshBinding(ast);

    // ⑨ 栈壳式花指令函数（try/finally 变体）
    stage('9. restoreFlowerFuncSpecial', ast, (a) => {
      traverse(a, restoreFlowerFuncSpecial);
      traverse(a, constantFold);
    }, { loop: 5 });
    refreshBinding(ast);

    // ⑩ 死代码剔除（内部固定点收敛）
    stage('10. removeDeadCode', ast, (a) => eliminateDeadCode(a));

    // ⑪ 死代码剔除后可能又露出可还原的控制流 / 花指令，再收尾跑一遍
    ast = reparse(ast);
    stage('11. restoreControlFlow', ast, (a) => traverse(a, restoreControlFlow), { loop: 2 });
    stage('11b. restoreFlowerFunc', ast, (a) => traverse(a, restoreFlowerFunc), { loop: 3 });
    stage('12. removeDeadCode', ast, (a) => eliminateDeadCode(a));

    // ⑬ 反调试 / 版本检测壳清理（jsjiami.com.v5：自校验递归、debugger 死循环、定时器、版本号）
    stage('13. removeAntiDebug', ast, (a) => traverse(a, removeAntiDebug));

    // 生成前做最后的可读性整理（不计入 16 个处理阶段）
    expandSequenceStatements(ast);

    const code = generate(ast, genOptions()).code;

    // 用 vm 编译做语法校验（不会执行代码），避免产出语法非法的结果
    try {
      new vm.Script(code, { filename: options.filename || 'result.js' });
    } catch (e) {
      throw new Error('产物语法校验失败：' + e.message);
    }

    const elapsedMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
    return { code, elapsedMs, stages };
  } finally {
    logger.setVerbose(prevVerbose);
    logger.resetCount();
    void prevCount;
  }
}

module.exports = { deobfuscate, normalizeSource };
