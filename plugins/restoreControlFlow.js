// 控制流平坦化还原插件
const types = require('@babel/types');
const logger = require('../utils/logger');

// 从字符串 `.split("|")`（含计算成员写法 `"a|b"["split"]("|")`）里取状态数组
function getSplitOrder(node) {
  if (!types.isCallExpression(node)) return null;
  const callee = node.callee;
  if (!types.isMemberExpression(callee)) return null;
  if (!types.isStringLiteral(callee.object)) return null;
  const prop = callee.property;
  const propName = callee.computed
    ? (types.isStringLiteral(prop) ? prop.value : null)
    : (types.isIdentifier(prop) ? prop.name : null);
  if (propName !== 'split') return null;
  const sepNode = node.arguments[0];
  const sep = types.isStringLiteral(sepNode) ? sepNode.value : '|';
  return callee.object.value.split(sep);
}

// 拿到状态数组，比如 var F = "6|4|2|3|1|5|0".split("|") 或 var F = ['6','4',...]
function getStateOrder(binding) {
  if (!binding.path.isVariableDeclarator()) return null;
  const initPath = binding.path.get('init');
  if (!initPath || !initPath.node) return null;

  // 优先用 Babel 静态求值（不执行代码，不会碰 eval）
  const { confident, value } = initPath.evaluate();
  if (confident && Array.isArray(value)) return value.map(String);

  // 兜底：手工拆 "...".split("|") / "...".split("|") 的计算成员变体
  return getSplitOrder(initPath.node);
}

function getCaseKey(casePath) {
  const test = casePath.node.test;
  if (types.isStringLiteral(test) || types.isNumericLiteral(test)) return String(test.value);
  return null;
}

// 收集 case 列表并把结尾的 continue/break 去掉；发现不满足条件的情况返回 null
function collectCases(switchPath) {
  const cases = switchPath.get('cases');
  const map = new Map();
  for (const casePath of cases) {
    if (!casePath.node.test) return null; // 有 default，状态表无法对应
    const key = getCaseKey(casePath);
    if (key == null || map.has(key)) return null;
    const consPath = casePath.get('consequent');
    if (!consPath.length) return null;

    const lastPath = consPath[consPath.length - 1];
    const isTerminator = (p) =>
      p.isContinueStatement() || p.isBreakStatement() || p.isReturnStatement() || p.isThrowStatement();
    if (!isTerminator(lastPath)) return null; // 有 fallthrough，线性重排会改变语义

    // 遍历 case 语句，检查有没有「跳回外层 while」的嵌套 continue/break
    let badJump = false;
    const isLoopNode = (n) =>
      types.isForStatement(n) || types.isWhileStatement(n) || types.isDoWhileStatement(n) ||
      types.isForInStatement(n) || types.isForOfStatement(n);
    const walk = (nodePath, loopDepth, switchDepth) => {
      const n = nodePath.node;
      if (!n) return;
      if (
        types.isFunctionDeclaration(n) || types.isFunctionExpression(n) ||
        types.isArrowFunctionExpression(n) || types.isObjectMethod(n) || types.isClassMethod(n)
      ) {
        return;
      }
      if (types.isContinueStatement(n)) {
        if (n.label) { badJump = true; return; } // 带标签跳转不处理
        if (loopDepth === 0) {
          // 只有 case 末尾那条顶层 continue 是合法的状态跳转
          if (nodePath !== lastPath) badJump = true;
        }
        return;
      }
      if (types.isBreakStatement(n)) {
        if (n.label) { badJump = true; return; }
        if (loopDepth === 0 && switchDepth === 0) {
          if (nodePath !== lastPath) badJump = true;
        }
        return;
      }
      let nextLoop = loopDepth;
      let nextSwitch = switchDepth;
      if (isLoopNode(n)) nextLoop++;
      else if (types.isSwitchStatement(n)) nextSwitch++;

      const keys = types.VISITOR_KEYS[n.type] || [];
      for (const key of keys) {
        const childPath = nodePath.get(key);
        if (!childPath) continue;
        if (Array.isArray(childPath)) {
          for (const c of childPath) {
            if (c && c.node) walk(c, nextLoop, nextSwitch);
          }
        } else if (childPath.node) {
          walk(childPath, nextLoop, nextSwitch);
        }
      }
    };
    for (const stmtPath of consPath) walk(stmtPath, 0, 0);
    if (badJump) return null;

    const stmts = consPath.slice(0, -1).map((s) => types.cloneNode(s.node, true));
    if (lastPath.isReturnStatement() || lastPath.isThrowStatement()) {
      stmts.push(types.cloneNode(lastPath.node, true));
    }
    map.set(key, stmts);
  }
  return map;
}

// 检查 switch 判别式 `W[t++]`：返回 { stateName, counterName, updateNode } 或 null
function parseDiscriminant(switchPath) {
  const discriminant = switchPath.get('discriminant');
  if (!discriminant.isMemberExpression() || !discriminant.node.computed) return null;
  const objectPath = discriminant.get('object');
  const propertyPath = discriminant.get('property');
  if (!objectPath.isIdentifier() || !propertyPath.isUpdateExpression()) return null;
  const update = propertyPath.node;
  if (update.operator !== '++' || update.prefix) return null; // 只支持 t++ 且累加
  if (!types.isIdentifier(update.argument)) return null;
  return { stateName: objectPath.node.name, counterName: update.argument.name, updateNode: update };
}

// 校验计数器：初始为 0，且在别处没有被读写
function isValidCounter(whilePath, counterName, updateNode) {
  const binding = whilePath.scope.getBinding(counterName);
  if (!binding) return false;
  if (!binding.path.isVariableDeclarator()) return false;
  const initPath = binding.path.get('init');
  if (!initPath || !initPath.node) return false;
  const evaluated = initPath.evaluate();
  if (!evaluated.confident || evaluated.value !== 0) return false;

  // 所有写操作只能是判别式里的那一次 t++
  for (const violation of binding.constantViolations) {
    if (violation.node !== updateNode) return false;
  }
  // 所有读操作也只能是判别式里的那个标识符
  for (const ref of binding.referencePaths) {
    if (ref.node !== updateNode.argument) return false;
  }
  return true;
}

/**
 * 控制流平坦化还原：
 *   while (true) { switch (F[t++]) { case '2': ...; continue; case '0': ...; continue; } break; }
 * 按状态数组的顺序把 case 里的语句重新排成顺序代码，整体替换掉 while。
 *
 * 只有在结构完全满足「线性状态机」时才还原，任何不确定情况（嵌套跳转、fallthrough、
 * 计数器被改写、状态表不匹配）都跳过，避免错误重排。
 */
const restoreControlFlow = {
  WhileStatement(path) {
    // ① while 条件必须恒真：while(true) / while(1) / while(!0)
    const test = path.get('test');
    if (test.evaluateTruthy() !== true) return;

    // ② while 体里是 switch（switch 后面可能还跟一条收尾的 break）
    const body = path.get('body').get('body');
    if (body.length === 0 || !body[0].isSwitchStatement()) return;
    if (body.slice(1).some((s) => !s.isBreakStatement())) return;
    const switchPath = body[0];

    const disc = parseDiscriminant(switchPath);
    if (!disc) return;

    const binding = path.scope.getBinding(disc.stateName);
    if (!binding) return;
    const order = getStateOrder(binding);
    if (!order) return;

    if (!isValidCounter(path, disc.counterName, disc.updateNode)) return;

    const caseMap = collectCases(switchPath);
    if (!caseMap) return;

    // 状态表必须恰好覆盖所有 case，且不重复
    if (order.length !== caseMap.size) return;
    const seen = new Set();
    for (const key of order) {
      if (seen.has(key)) return;
      seen.add(key);
      if (!caseMap.has(key)) {
        logger.log('控制流还原跳过：状态表与 case 不匹配', disc.stateName, key);
        return;
      }
    }
    for (const key of caseMap.keys()) {
      if (!seen.has(key)) return;
    }

    const result = [];
    for (const key of order) result.push(...caseMap.get(key));

    logger.log('控制流还原---', disc.stateName, order.join(' -> '));
    path.replaceWithMultiple(result);
    // 不在这里直接 scope.crawl()：遍历中途重建作用域会破坏同一遍遍历中后续兄弟路径的绑定，
    // 导致同一作用域里紧随其后的 while-switch 被误判跳过；由调用方按轮次重新遍历刷新。
  },
};

module.exports = restoreControlFlow;