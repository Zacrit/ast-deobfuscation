// 单元测试 + 端到端回归测试：node test/run-tests.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const parser = require('@babel/parser');
const traverse = require('@babel/traverse').default;
const generate = require('@babel/generator').default;

const ROOT = path.resolve(__dirname, '..');
const logger = require(path.join(ROOT, 'utils', 'logger'));
logger.setVerbose(false);

const { constantFold } = require(path.join(ROOT, 'plugins', 'constantFold'));
const simplifyLiteral = require(path.join(ROOT, 'plugins', 'simplifyLiteral'));
const mergeMemberAssignments = require(path.join(ROOT, 'plugins', 'mergeMemberAssignments'));
const restoreFlowerString = require(path.join(ROOT, 'plugins', 'restoreFlowerString'));
const restoreAlias = require(path.join(ROOT, 'plugins', 'restoreAlias'));
const decryptString = require(path.join(ROOT, 'plugins', 'decryptString'));
const restoreFlowerFunc = require(path.join(ROOT, 'plugins', 'restoreFlowerFunc'));
const restoreFlowerFuncSpecial = require(path.join(ROOT, 'plugins', 'restoreFlowerFuncSpecial'));
const restoreControlFlow = require(path.join(ROOT, 'plugins', 'restoreControlFlow'));
const { eliminateDeadCode } = require(path.join(ROOT, 'plugins', 'removeDeadCode'));
const removeAntiDebug = require(path.join(ROOT, 'plugins', 'removeAntiDebug'));
const { deobfuscate, normalizeSource } = require(path.join(ROOT, 'lib', 'deobfuscate'));

function parse(code) {
  return parser.parse(code, { sourceType: 'script' });
}

function runPlugin(code, plugin, passes = 1) {
  let ast = parse(code);
  for (let i = 0; i < passes; i++) traverse(ast, plugin);
  return { code: generate(ast, { comments: false, jsescOption: { minimal: true } }).code, ast };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ---------------- constantFold ----------------
test('constantFold: 折叠二元/一元常量，跳过含逗号表达式与 Infinity', () => {
  const out = runPlugin(
    'var a = 1 + 2 * 3; var b = !0; var c = (foo(), 1) + 2; var d = 1 / 0;',
    constantFold
  ).code;
  assert.ok(out.includes('var a = 7;'), out);
  assert.ok(out.includes('var b = true;'), out);
  assert.ok(out.includes('foo()') && out.includes('+ 2'), '含副作用逗号表达式不应被折叠掉: ' + out);
  assert.ok(out.includes('1 / 0'), 'Infinity 不应被折叠: ' + out);
});

// ---------------- simplifyLiteral ----------------
test('simplifyLiteral: 进制与 Unicode 转义规范化', () => {
  const out = runPlugin(
    'var a = 0x10 + 0b101 + 0o17 + 1_000; var s = "\\x41\\u0062";',
    simplifyLiteral
  ).code;
  assert.ok(out.includes('16'), out);
  assert.ok(out.includes('5'), out);
  assert.ok(out.includes('15'), out);
  assert.ok(out.includes('1000'), out);
  assert.ok(out.includes('"Ab"'), out);
});

// ---------------- mergeMemberAssignments ----------------
test('mergeMemberAssignments: 合并同层的成员赋值', () => {
  const out = runPlugin(
    'var o = { a: 1 }; o.b = 2; o["c"] = 3; console.log(o.a, o.b, o.c);',
    mergeMemberAssignments
  ).code;
  assert.ok(!out.includes('o.b ='), out);
  assert.ok(!out.includes('o["c"] ='), out);
  assert.ok(/var o = \{\s*a: 1,\s*b: 2,\s*c: 3\s*\}/.test(out), out);
  assert.ok(out.includes('console.log(o.a, o.b, o.c);'), out);
});

test('mergeMemberAssignments: 函数体/循环体里的赋值不提升', () => {
  const foo = 'var o = { a: 1 }; function f() { o.b = 2; }';
  const loop = 'var o = {}; for (var i = 0; i < 1; i++) { o.x = i; }';
  assert.ok(runPlugin(foo, mergeMemberAssignments).code.includes('o.b = 2;'));
  assert.ok(runPlugin(loop, mergeMemberAssignments).code.includes('o.x = i;'));
});

test('mergeMemberAssignments: 读取早于写入 / 对象整体使用 / 重新赋值时不合并', () => {
  const readFirst = 'var o = {}; console.log(o.x); o.x = 1;';
  assert.ok(runPlugin(readFirst, mergeMemberAssignments).code.includes('o.x = 1;'));

  const usedAsWhole = 'var o = { a: 1 }; o.b = 2; foo(o);';
  assert.ok(runPlugin(usedAsWhole, mergeMemberAssignments).code.includes('o.b = 2;'));

  const reassigned = 'var o = {}; o.x = 1; o = {};';
  assert.ok(runPlugin(reassigned, mergeMemberAssignments).code.includes('o.x = 1;'));
});

// ---------------- restoreAlias ----------------
test('restoreAlias: 还原别名链', () => {
  const out = runPlugin(
    'var orig = function () {}; var a = orig; var b = a; b(); console.log(a);',
    restoreAlias
  ).code;
  assert.ok(out.includes('orig();'), out);
  assert.ok(out.includes('console.log(orig);'), out);
  assert.ok(!out.includes('b();'), out);
});

test('restoreAlias: 引用处被同名变量遮蔽时不替换', () => {
  const out = runPlugin(
    'var orig = 1; var a = orig; function f() { var orig = 2; return a; } console.log(a);',
    restoreAlias
  ).code;
  assert.ok(out.includes('return a;'), '被遮蔽的引用不应替换: ' + out);
  assert.ok(out.includes('console.log(orig);'), out);
});

test('restoreAlias: 别名环不会死循环，重新赋值的别名不处理', () => {
  const cycle = runPlugin('var a = b; var b = a; console.log(a, b);', restoreAlias).code;
  assert.ok(cycle.length > 0);

  const reassigned = runPlugin('var orig = 1; var a = orig; a = 2; console.log(a);', restoreAlias).code;
  assert.ok(reassigned.includes('console.log(a);'), reassigned);
});

test('restoreAlias: 目标变量随后被重新赋值时不能内联（变量交换回归）', () => {
  const src = 'var a = 1, b = 2; var t = a; a = b; b = t; console.log(a, b);';
  const out = runPlugin(src, restoreAlias).code;
  assert.ok(out.includes('var t = a'), '应保留临时变量声明: ' + out);
  assert.ok(out.includes('b = t'), 'b 应赋值为临时变量而不是已改写的 a: ' + out);
  assert.strictEqual(vm.runInNewContext('(function () { ' + out + ' return JSON.stringify([a, b]); })()'), '[2,1]');
});

// ---------------- restoreFlowerString ----------------
test('restoreFlowerString: 原始字面量属性还原（点号与计算成员）', () => {
  const out = runPlugin(
    'var o = { greet: "hi" }; console.log(o.greet, o["greet"]);',
    restoreFlowerString
  ).code;
  assert.ok(out.includes('console.log("hi", "hi");'), out);
});

test('restoreFlowerString: 自包含函数只在直接调用时克隆替换', () => {
  const out = runPlugin(
    'var o = { f: function (x) { return x + 1; } }; o.f(2);',
    restoreFlowerString
  ).code;
  assert.ok(!out.includes('o.f('), out);
  assert.ok(/function\s*\(x\)/.test(out), out);
  // 再经 restoreFlowerFunc 应能内联
  const inlined = runPlugin(out, restoreFlowerFunc).code;
  assert.ok(inlined.includes('2 + 1'), inlined);
});

test('restoreFlowerString: 依赖 this / 自由变量 / 非调用位置的函数不替换', () => {
  const thisFn = runPlugin('var o = { f: function () { return this.x; } }; o.f();', restoreFlowerString).code;
  assert.ok(thisFn.includes('o.f();'), thisFn);

  const freeVar = runPlugin('var outer = 1; var o = { f: function () { return outer; } }; o.f();', restoreFlowerString).code;
  assert.ok(freeVar.includes('o.f();'), freeVar);

  const valueRef = runPlugin('var o = { f: function () { return 1; } }; var g = o.f;', restoreFlowerString).code;
  assert.ok(valueRef.includes('var g = o.f;'), valueRef);
});

test('restoreFlowerString: 数组等共享状态、写入目标、对象整体使用时不替换', () => {
  const arr = runPlugin('var o = { arr: [] }; o.arr.push(1);', restoreFlowerString).code;
  assert.ok(arr.includes('o.arr.push(1);'), arr);

  const assign = runPlugin('var o = { s: "a" }; o.s = "b"; console.log(o.s);', restoreFlowerString).code;
  assert.ok(assign.includes('o.s = "b";'), assign);
  assert.ok(assign.includes('console.log(o.s);'), assign);

  const update = runPlugin('var o = { x: 1 }; o.x++;', restoreFlowerString).code;
  assert.ok(update.includes('o.x++;'), update);

  const del = runPlugin('var o = { x: 1 }; delete o.x;', restoreFlowerString).code;
  assert.ok(del.includes('delete o.x;'), del);

  const whole = runPlugin('var o = { a: 1 }; foo(o); console.log(o.a);', restoreFlowerString).code;
  assert.ok(whole.includes('console.log(o.a);'), whole);
});

// ---------------- restoreFlowerFunc ----------------
test('restoreFlowerFunc: 常规花指令函数内联', () => {
  const out = runPlugin('var r = function (a, b) { return a + b; }(1, 2);', restoreFlowerFunc).code;
  assert.ok(out.includes('var r = 1 + 2;'), out);
});

test('restoreFlowerFunc: 嵌套花指令函数不因旧绑定路径报错（回归）', () => {
  const out = runPlugin(
    'var r = function (a) { return function (b) { return a + b; }(2); }(1);',
    restoreFlowerFunc
  ).code;
  assert.ok(out.includes('var r = 1 + 2;'), out);
});

test('restoreFlowerFunc: 形参多次引用 / 丢弃副作用实参 / 依赖 this 时不内联', () => {
  const repeated = runPlugin('var r = function (a) { return a + a; }(side());', restoreFlowerFunc).code;
  assert.ok(repeated.includes('function (a)'), repeated);

  const dropped = runPlugin('var r = function (a) { return 1; }(side());', restoreFlowerFunc).code;
  assert.ok(dropped.includes('side()'), dropped);

  const pureDropped = runPlugin('var r = function (a) { return 1; }(2);', restoreFlowerFunc).code;
  assert.ok(pureDropped.includes('var r = 1;'), pureDropped);

  const thisFn = runPlugin('var r = function () { return this.x; }();', restoreFlowerFunc).code;
  assert.ok(thisFn.includes('this.x'), thisFn);
});

// ---------------- restoreFlowerFuncSpecial ----------------
test('restoreFlowerFuncSpecial: 栈壳（try/finally + push/pop）还原', () => {
  const out = runPlugin(
    'var r = function (a, b) { try { s.push(175); var x = 2; return a < b; } finally { s.pop(); } }(1, 2);',
    restoreFlowerFuncSpecial
  ).code;
  assert.ok(out.includes('var r = 1 < 2;'), out);
});

test('restoreFlowerFuncSpecial: 动态栈变量名还原', () => {
  const out = runPlugin(
    'var r = function (q) { try { stack.push(1); return q; } finally { stack.pop(); } }(5);',
    restoreFlowerFuncSpecial
  ).code;
  assert.ok(out.includes('var r = 5;'), out);
});

test('restoreFlowerFuncSpecial: 非线性初始化 / 副作用 push / return 引用栈 / catch / 参数多次引用 时跳过', () => {
  const impureVar = runPlugin('var r = function (a) { try { s.push(1); var x = side(); return a; } finally { s.pop(); } }(1);', restoreFlowerFuncSpecial).code;
  assert.ok(impureVar.includes('finally'), impureVar);

  const impurePush = runPlugin('var r = function (a) { try { s.push(side()); return a; } finally { s.pop(); } }(1);', restoreFlowerFuncSpecial).code;
  assert.ok(impurePush.includes('finally'), impurePush);

  const useStack = runPlugin('var r = function (a) { try { s.push(1); return s.length + a; } finally { s.pop(); } }(1);', restoreFlowerFuncSpecial).code;
  assert.ok(useStack.includes('finally'), useStack);

  const withCatch = runPlugin('var r = function (a) { try { s.push(1); return a; } catch (e) {} finally { s.pop(); } }(1);', restoreFlowerFuncSpecial).code;
  assert.ok(withCatch.includes('finally'), withCatch);

  const repeated = runPlugin('var r = function (a) { try { s.push(1); return a + a; } finally { s.pop(); } }(side());', restoreFlowerFuncSpecial).code;
  assert.ok(repeated.includes('finally'), repeated);

  const thisFn = runPlugin('var r = function () { try { s.push(1); return this.x; } finally { s.pop(); } }();', restoreFlowerFuncSpecial).code;
  assert.ok(thisFn.includes('finally'), thisFn);
});

// ---------------- restoreControlFlow ----------------
test('restoreControlFlow: 计算成员 split 状态表按序还原', () => {
  const out = runPlugin(
    'function test(n) { var order = "1|0|2"["split"]("|"), i = 0; while (true) { switch (order[i++]) { case "0": foo(n); continue; case "1": var x = n + 1; continue; case "2": return x; } break; } }',
    restoreControlFlow
  ).code;
  assert.ok(!out.includes('while'), out);
  assert.ok(!out.includes('switch'), out);
  const iX = out.indexOf('var x = n + 1;');
  const iFoo = out.indexOf('foo(n);');
  const iRet = out.indexOf('return x;');
  assert.ok(iX >= 0 && iFoo > iX && iRet > iFoo, out);
});

test('restoreControlFlow: 点号 split 也可识别，case 内嵌循环的 continue/break 不误判', () => {
  const out = runPlugin(
    'function sum() { var seq = "0|1".split("|"), i = 0, total = 0; while (true) { switch (seq[i++]) { case "0": for (var j = 0; j < 3; j++) { if (j === 1) continue; total += j; } continue; case "1": return total; } break; } }',
    restoreControlFlow
  ).code;
  assert.ok(!out.includes('while'), out);
  assert.ok(out.includes('for (var j = 0; j < 3; j++)'), out);
  assert.ok(out.includes('return total;'), out);
});

test('restoreControlFlow: 不满足线性状态机条件时全部跳过', () => {
  const cases = {
    fallthrough: 'var s = "0|1".split("|"), i = 0; while (true) { switch (s[i++]) { case "0": foo(); case "1": throw 1; } break; }',
    nonzeroCounter: 'var s = "0|1".split("|"), i = 1; while (true) { switch (s[i++]) { case "0": foo(); continue; case "1": throw 1; } break; }',
    counterMutated: 'var s = "0|1".split("|"), i = 0; while (true) { switch (s[i++]) { case "0": i += 2; continue; case "1": throw 1; } break; }',
    duplicateKey: 'var s = "0|0".split("|"), i = 0; while (true) { switch (s[i++]) { case "0": foo(); continue; case "0": throw 1; } break; }',
    hasDefault: 'var s = "0".split("|"), i = 0; while (true) { switch (s[i++]) { case "0": foo(); continue; default: throw 1; } break; }',
    nestedJumpOut: 'var s = "0|1".split("|"), i = 0; while (true) { switch (s[i++]) { case "0": if (x) { continue; } foo(); continue; case "1": throw 1; } break; }',
    orderMismatch: 'var s = "0|1|2".split("|"), i = 0; while (true) { switch (s[i++]) { case "0": foo(); continue; case "1": throw 1; } break; }',
    labeledWhile: 'var s = "0|1".split("|"), i = 0; lbl: while (true) { switch (s[i++]) { case "0": foo(); continue lbl; case "1": throw 1; } break; }',
  };
  for (const [name, code] of Object.entries(cases)) {
    const out = runPlugin(code, restoreControlFlow).code;
    assert.ok(out.includes('while'), `${name} 应保持原样: ${out}`);
  }
});

// ---------------- removeDeadCode ----------------
test('removeDeadCode: 恒真 if、恒定三元、恒假分支', () => {
  const ast = parse('if (true) { a(); } else { b(); } if (false) { c(); } var x = 1 ? 2 : 3; console.log(x);');
  eliminateDeadCode(ast);
  const code = generate(ast).code;
  assert.ok(code.includes('a();'), code);
  assert.ok(!code.includes('b();') && !code.includes('c();'), code);
  assert.ok(code.includes('var x = 2;'), code);
});

test('removeDeadCode: 不碰有副作用的 if 判定', () => {
  const ast = parse('if (side()) { a(); } else { b(); }');
  eliminateDeadCode(ast);
  const code = generate(ast).code;
  assert.ok(code.includes('if (side())'), code);
  assert.ok(code.includes('a();') && code.includes('b();'), code);
});

test('removeDeadCode: 删除 return 后不可达语句但保留函数声明提升', () => {
  const ast = parse('function f() { return g(); console.log("dead"); function g() { return 2; } } f();');
  eliminateDeadCode(ast);
  const code = generate(ast).code;
  assert.ok(!code.includes('console.log("dead")'), code);
  assert.ok(code.includes('function g()'), code);
  assert.ok(code.includes('return g();'), code);
});

test('removeDeadCode: 删除未引用的纯初始化变量与未引用函数，保留有副作用初始化和被引用函数', () => {
  const ast = parse(
    'var a = 1; var b = side(); function unused() { return 1; } function used() { return 2; } console.log(used());'
  );
  eliminateDeadCode(ast);
  const code = generate(ast).code;
  assert.ok(!/var a\b/.test(code), code);
  assert.ok(code.includes('var b = side();'), code);
  assert.ok(!code.includes('function unused'), code);
  assert.ok(code.includes('function used'), code);
});

test('removeDeadCode: if 里的函数声明移出后不能被误删（回归）', () => {
  const src = 'var out = function () { if (true) { function f(x) { return x + 1; } return f(1); } }();';
  const ast = parse(src);
  eliminateDeadCode(ast);
  const code = generate(ast).code;
  assert.ok(code.includes('function f(x)'), code);
  const result = vm.runInNewContext(code + '; out;');
  assert.strictEqual(result, 2);
});

test('removeDeadCode: 删除控制流还原后遗留且未引用的状态顺序表（回归）', () => {
  const src = 'function f() { var order = "1|0"["split"]("|"); var dot = "0|1".split("|"); return 42; } console.log(f());';
  const ast = parse(src);
  eliminateDeadCode(ast);
  const code = generate(ast).code;
  assert.ok(!code.includes('split'), '未引用的状态顺序表应删除: ' + code);
  assert.strictEqual(vm.runInNewContext(code + '; f();'), 42);
  // 被引用的顺序表不能删
  const usedAst = parse('var order = "1|0"["split"]("|"); console.log(order);');
  eliminateDeadCode(usedAst);
  const usedCode = generate(usedAst).code;
  assert.ok(usedCode.includes('split'), '仍被引用的顺序表必须保留: ' + usedCode);
});

// ---------------- removeAntiDebug ----------------
test('removeAntiDebug: 移除 jsjiami 版本/自校验壳、debugger 死循环函数、定时器与版本号', () => {
  const src = [
    ';var encode_version = "jsjiami.com.v5";',
    '(function (_a) {',
    '  var helper = function () { return function (f, x) { if (x) { var r = x.apply(f, arguments); x = null; return r; } }; }();',
    '  var check = helper(this, function () {',
    '    var rec1 = function (s) { if (s.indexOf(false)) rec2(s); };',
    '    var rec2 = function (s) { if (s.indexOf("true"[3]) !== 3) rec1(s); };',
    '    rec1("indexOf");',
    '  });',
    '  check();',
    '  _a["alert"]("删除版本号，js会定期弹窗");',
    '})(window);',
    'function debugFn(arg) {',
    '  function walk(i) {',
    '    if (typeof i === "string") { var f = function () { while (true) {} }; return f(); }',
    '    debugger;',
    '    walk(++i);',
    '  }',
    '  try { if (arg) { return walk; } else { walk(0); } } catch (e) {}',
    '}',
    'setInterval(function () { debugFn(); }, 4000);',
    'encode_version = "jsjiami.com.v5";',
    'globalThis.__result = 42;',
  ].join('\n');
  const out = runPlugin(src, removeAntiDebug).code;
  assert.ok(!out.includes('jsjiami'), out);
  assert.ok(!out.includes('encode_version'), out);
  assert.ok(!out.includes('debugger'), out);
  assert.ok(!out.includes('setInterval'), out);
  assert.ok(!out.includes('debugFn'), out);
  assert.ok(out.includes('__result = 42'), out);
  assert.strictEqual(vm.runInNewContext(out + '; __result;'), 42);
});

test('removeAntiDebug: 保留普通业务函数、debugger 与定时器', () => {
  const src = [
    'function tick() { return 1; }',
    'function withDebugger() { debugger; return 2; }',
    'function infiniteButSafe() { debugger; var n = 0; while (true) { if (++n > 2) break; } return n; }',
    'setInterval(function () { tick(); }, 1000);',
    '(function () { globalThis.__kept = tick() + withDebugger() + infiniteButSafe(); })();',
  ].join('\n');
  const out = runPlugin(src, removeAntiDebug).code;
  assert.ok(out.includes('function tick()'), out);
  assert.ok(out.includes('debugger'), out);
  assert.ok(out.includes('setInterval'), out);
  assert.ok(out.includes('withDebugger'), out);
  assert.ok(out.includes('infiniteButSafe'), out);
});

// ---------------- decryptString ----------------
test('decryptString: 合成 jsjiami 解密脚手架还原 + 清理', () => {
  const src = [
    'var arr = ["a", "b", "c"];',
    '(function (a, n) { var f = function (i) { while (--n) a.push(a.shift()); }; f(a); })(arr, 1);',
    'var dec = function (i, k) { i = i - 0; return arr[i] + k; };',
    'var out = dec("0x1", "X");',
    'console.log(dec("0x0", "Y"), out);',
  ].join('\n');
  const out = runPlugin(src, decryptString).code;
  assert.ok(out.includes('var out = "cX";'), out);
  assert.ok(out.includes('console.log("bY", out);'), out);
  assert.ok(!out.includes('dec('), '解密函数应被清理: ' + out);
  assert.ok(!out.includes('arr'), '字符串数组应被清理: ' + out);
  assert.ok(!out.includes('while'), '轮转 IIFE 应被清理: ' + out);
});

test('decryptString: 仍有解不掉的调用点时保留解密脚手架', () => {
  const src = [
    'var arr = ["a", "b"];',
    '(function (a, n) { while (--n) a.push(a.shift()); })(arr, 0);',
    'var dec = function (i, k) { i = i - 0; return arr[i]; };',
    'var y = dec("0x0", "k");',
    'var x = dec(key, "k");',
  ].join('\n');
  const out = runPlugin(src, decryptString).code;
  assert.ok(out.includes('var y = "a";'), out);
  assert.ok(out.includes('dec(key, "k")'), out);
  assert.ok(out.includes('var dec = function'), out);
});

test('decryptString: 紧凑单行生成让 Function.toString 自校验用原生 RegExp 自然通过', () => {
  const src = [
    'var arr = ["a", "b"];',
    '(function (a, n) { while (--n) a.push(a.shift()); })(arr, 0);',
    'var dec = function (i, k) {',
    '  if (dec.__ready === undefined) {',
    '    var box = function () {',
    '      this.mnakhj = function () {',
    "        return 'newState';",
    '      };',
    '    };',
    '    box.prototype.check = function () {',
    String.raw`      var ok = new RegExp("\\w+ *\\( *\\) *{\\w+ *['|\"].+['|\"];? *}").test(this.mnakhj.toString());`,
    '      if (!ok) { while (true) {} }',
    // 沙箱里必须是原生 RegExp：x.test('y') 应为 false；若再有人覆盖 test 强行返回 true，这里会死循环超时
    '      if (new RegExp("x").test("y")) { while (true) {} }',
    '    };',
    '    new box().check();',
    '    dec.__ready = true;',
    '  }',
    '  i = i - 0; return arr[i] + k;',
    '};',
    'var out = dec("0x1", "X");',
  ].join('\n');
  const start = Date.now();
  const out = runPlugin(src, decryptString).code;
  const elapsed = Date.now() - start;
  assert.ok(out.includes('var out = "bX";'), out);
  assert.ok(!out.includes('dec('), out);
  assert.ok(!out.includes('while'), out);
  assert.ok(elapsed < 2000, '紧凑模式应一次通过，不应触发超时: ' + elapsed);
});

test('decryptString: 解密函数永久死循环时超时降级不挂死并保留脚手架', () => {
  const src = [
    'var arr = ["a", "b"];',
    '(function (a, n) { while (--n) a.push(a.shift()); })(arr, 0);',
    'var dec = function (i, k) { while (true) {} return arr[i] + k; };',
    'var safe = 1;',
    'var out = dec("0x0", "k");',
  ].join('\n');
  const start = Date.now();
  const out = runPlugin(src, decryptString).code;
  const elapsed = Date.now() - start;
  assert.ok(out.includes('dec("0x0", "k")'), out);
  assert.ok(out.includes('var dec = function'), out);
  assert.ok(out.includes('var safe = 1'), out);
  assert.ok(elapsed >= 300, '应真实进入沙箱调用并等到超时，而不是跳过: ' + elapsed);
  assert.ok(elapsed < 5000, '耗时过长: ' + elapsed);
});

test('输入规范化: 控制台带引号字符串自动去壳反转义，普通代码不变', () => {
  const inner = 'var $a = [\'\\x46\'];\nconsole.log("ok", $a);';
  assert.strictEqual(normalizeSource(JSON.stringify(inner)), inner);
  assert.strictEqual(normalizeSource('  ' + JSON.stringify(JSON.stringify(inner)) + '  '), inner);
  const singleQuoted = "'" + inner.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n') + "'";
  assert.strictEqual(normalizeSource(singleQuoted), inner);
  assert.strictEqual(normalizeSource('var a = 1;'), 'var a = 1;');
  assert.strictEqual(normalizeSource(JSON.stringify('hello world')), JSON.stringify('hello world'));
  const res = deobfuscate(JSON.stringify('var a = 1 + 2; globalThis.__out = a;'));
  assert.ok(res.code.includes('var a = 3;') && res.code.includes('globalThis.__out = a;'), res.code);
});

// ---------------- 端到端 ----------------
test('端到端 CLI: 合成样本全流程输出可运行且语义正确', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrx09-e2e-'));
  const input = path.join(tmpDir, 'in.js');
  const output = path.join(tmpDir, 'out.js');
  const src = [
    'var encode_version = "jsjiami.com.v5";',
    'var _arr = ["aGVsbG8=", "d29ybGQ="];',
    '(function (_a, _n) { var _f = function (_i) { while (--_n) _a.push(_a.shift()); }; _f(_a); })(_arr, 1);',
    'var _dec = function (_i, _k) { _i = _i - 0; if (!_dec.once) return "trap"; return _arr[_i]; };',
    'var _obj = { add: function (_x, _y) { return _x + _y; }, tag: "ok" };',
    'var _v = _dec("0x0", "k");',
    'var _seq = "1|0"["split"]("|"), _idx = 0;',
    'while (true) { switch (_seq[_idx++]) { case "0": var _res = _obj.add(1, 2); continue; case "1": var _first = _v; continue; } break; }',
    'globalThis.__result = { first: _first, res: _res, v: _v, enc: _obj.add(3, 4) };',
  ].join('\n');
  fs.writeFileSync(input, src);
  execFileSync(process.execPath, [path.join(ROOT, 'main.js'), input, output], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  const code = fs.readFileSync(output, 'utf8');
  assert.ok(!code.includes('_dec('), code);
  assert.ok(!code.includes('while'), code);
  assert.ok(!code.includes('switch'), code);
  const result = JSON.parse(vm.runInNewContext(code + '; JSON.stringify(__result);'));
  assert.deepStrictEqual(result, { first: 'd29ybGQ=', res: 3, v: 'd29ybGQ=', enc: 7 });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('端到端 CLI: 真实样本 混淆.js 全流程产出干净且 JSEncrypt 加解密正常', () => {
  const sample = path.join(ROOT, '混淆.js');
  if (!fs.existsSync(sample)) {
    console.log('  (跳过：未找到 混淆.js)');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yrx09-real-'));
  const output = path.join(tmpDir, 'result.js');
  const stdout = execFileSync(process.execPath, [path.join(ROOT, 'main.js'), sample, output], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ok(stdout.includes('完成'), stdout);
  const code = fs.readFileSync(output, 'utf8');
  assert.ok(code.length < 200000, '产物应显著缩小: ' + code.length);
  assert.ok(!code.includes('_0x56ae'), '残留字符串解密函数');
  assert.ok(!/while\s*\(\s*true\s*\)\s*\{(?:\s|\n)*switch/.test(code), '残留 while-switch 平坦化');
  assert.ok(code.includes('JSEncrypt'), '业务代码 JSEncrypt 应保留');
  assert.ok(!code.includes('jsjiami'), '反调试版本检测壳应被清理');
  assert.ok(!code.includes('encode_version'), '版本号标记应被清理');
  assert.ok(!/\bdebugger\s*;/.test(code), '反调试 debugger 应被清理');
  const cut = code.indexOf('window["decrypt"]');
  assert.ok(cut > 0, '应保留 window.decrypt 入口');

  // 反调试壳应已被清理，整段产物直接执行不会出现自检无限递归
  const sandbox = { console, navigator: { appName: 'Netscape', userAgent: 'Mozilla/5.0' }, global: [] };
  vm.createContext(sandbox);
  vm.runInContext('var window = this; var self = this;', sandbox);
  vm.runInContext(code, sandbox, { timeout: 5000 });
  const JSEncrypt = vm.runInContext('window.JSEncrypt', sandbox);
  assert.strictEqual(typeof JSEncrypt, 'function');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const enc = new JSEncrypt();
  enc.setPublicKey(publicKey.export({ type: 'spki', format: 'pem' }));
  const msg = 'yrx09-解混淆回归测试-' + Date.now();
  const cipher = enc.encrypt(msg);
  assert.ok(typeof cipher === 'string' && cipher.length > 0);
  const dec = new JSEncrypt();
  dec.setPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.strictEqual(dec.decrypt(cipher), msg);

  // 导出的公私钥必须能被标准库解析且与输入一致（回归：避免 ASN.1 / OID 编码被错误改写）
  assert.strictEqual(
    crypto.createPublicKey(enc.getPublicKey()).export({ type: 'spki', format: 'pem' }),
    publicKey.export({ type: 'spki', format: 'pem' })
  );
  assert.strictEqual(
    crypto.createPrivateKey(dec.getPrivateKey()).export({ type: 'pkcs8', format: 'pem' }),
    privateKey.export({ type: 'pkcs8', format: 'pem' })
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------- run ----------------
let passed = 0;
let failed = 0;
for (const t of tests) {
  const t0 = Date.now();
  try {
    t.fn();
    passed++;
    console.log(`ok - ${t.name} (${Date.now() - t0}ms)`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${t.name}`);
    console.error(e && e.stack ? e.stack : e);
  }
}
console.log(`\n${passed} passed, ${failed} failed, total ${tests.length}`);
process.exitCode = failed ? 1 : 0;
