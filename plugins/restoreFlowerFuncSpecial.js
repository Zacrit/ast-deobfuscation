// 花指令函数栈壳变体还原
const types = require('@babel/types');
const logger = require('../utils/logger');

// 从 finally 块里取出栈变量名：形如 `xxx.pop();`
function getStackName(finallyBody) {
  if (finallyBody.length !== 1) return null;
  const stmt = finallyBody[0];
  if (!stmt.isExpressionStatement()) return null;
  const call = stmt.get('expression');
  if (!call.isCallExpression()) return null;
  const callee = call.get('callee');
  if (!callee.isMemberExpression()) return null;
  const obj = callee.get('object');
  if (!obj.isIdentifier()) return null;
  const prop = callee.get('property');
  const propName = callee.node.computed
    ? (prop.isStringLiteral() ? prop.node.value : null)
    : (prop.isIdentifier() ? prop.node.name : null);
  if (propName !== 'pop') return null;
  return obj.node.name;
}

// try 块里 return 之前允许出现的「种子」语句：
//   stack.push(纯参数)、纯初始化的 var 声明、空语句
function isSeedLike(stmtPath, stackName) {
  const node = stmtPath.node;
  if (stmtPath.isEmptyStatement()) return true;
  if (stmtPath.isVariableDeclaration()) {
    return stmtPath.get('declarations').every((d) => {
      const init = d.get('init');
      return !init.node || init.isPure();
    });
  }
  if (stmtPath.isExpressionStatement() && stmtPath.get('expression').isCallExpression()) {
    const call = stmtPath.get('expression');
    const callee = call.get('callee');
    if (!callee.isMemberExpression()) return false;
    const obj = callee.get('object');
    if (!obj.isIdentifier({ name: stackName })) return false;
    const prop = callee.get('property');
    const propName = callee.node.computed
      ? (prop.isStringLiteral() ? prop.node.value : null)
      : (prop.isIdentifier() ? prop.node.name : null);
    if (propName !== 'push') return false;
    // push 的参数也不能有副作用（push 本身会被整体删掉）
    return call.get('arguments').every((a) => !a.isSpreadElement() && a.isPure());
  }
  return false;
}

function isSelfContained(exprPath) {
  if (exprPath.isThisExpression()) return false;
  let ok = true;
  exprPath.traverse({
    ThisExpression() { ok = false; },
    Super() { ok = false; },
    MetaProperty() { ok = false; },
    Identifier(p) {
      if (p.node.name === 'arguments' && p.isReferencedIdentifier()) ok = false;
    },
  });
  return ok;
}

// 逐级校验路径到 Program 的父子链接，避免使用脱离 AST 的旧绑定路径
function isLivePath(p) {
  if (!p || p.removed || !p.node) return false;
  let cur = p;
  while (cur.parentPath) {
    const parent = cur.parentPath;
    if (!parent.node || !cur.node) return false;
    if (cur.inList) {
      const list = parent.node[cur.listKey];
      if (!Array.isArray(list) || list !== cur.container || list[cur.key] !== cur.node) return false;
    } else if (parent.node[cur.key] !== cur.node || cur.container !== parent.node) {
      return false;
    }
    cur = parent;
    if (cur.isProgram()) return true;
  }
  return cur.isProgram();
}

/**
 * 花指令函数还原（第二步 · 栈壳变体）：
 * function (R, q) { try { a.push(175); var Da = d; return R < q; } finally { a.pop(); } }
 * 这一种多了 try/finally 与入栈出栈，和常规形态「只有一条 return」不同，需要单独识别。
 *
 * 与旧版的区别：
 *   - 栈变量名不再写死为 a，而是从 finally 的 `.pop()` 里动态取；
 *   - var 初始化必须是纯表达式，避免丢掉副作用；
 *   - 有 catch 分支不处理；
 *   - 与 restoreFlowerFunc 同样的形参次数 / 实参副作用检查。
 */
const restoreFlowerFuncSpecial = {
  CallExpression: {
    exit(path) {
      const callee = path.get('callee');
      const args = path.get('arguments');
      if (!callee.isFunctionExpression()) return;
      if (callee.node.async || callee.node.generator) return;
      if (args.some((a) => a.isSpreadElement())) return;

      const params = callee.get('params');
      if (args.length === 0 || args.length !== params.length) return;
      if (!params.every((p) => p.isIdentifier())) return;

      // 函数体只有一条 try/finally
      const body = callee.get('body').get('body');
      if (body.length !== 1 || !body[0].isTryStatement() || !body[0].node.finalizer) return;
      const tryPath = body[0];
      if (tryPath.node.handler) return; // 有 catch 不处理

      // finally 只有 xxx.pop()
      const finallyBody = tryPath.get('finalizer').get('body');
      const stackName = getStackName(finallyBody);
      if (!stackName) return;

      // return 是 try 块最后一条；它前面只允许 push / 纯 var / 空语句
      const tryBody = tryPath.get('block').get('body');
      const returnPath = tryBody[tryBody.length - 1];
      if (!returnPath || !returnPath.isReturnStatement() || !returnPath.node.argument) return;
      for (let i = 0; i < tryBody.length - 1; i++) {
        if (!isSeedLike(tryBody[i], stackName)) return;
      }
      const retArg = returnPath.get('argument');
      if (!isSelfContained(retArg)) return;
      // return 表达式不能引用栈数组本身
      let usesStack = false;
      retArg.traverse({
        Identifier(p) {
          if (p.node.name === stackName && p.isReferencedIdentifier()) usesStack = true;
        },
      });
      if (usesStack) return;

      // 形参引用次数 / 实参纯度检查
      const collectReplacements = () => {
        const list = [];
        let stale = false;
        for (let i = 0; i < params.length; i++) {
          const binding = callee.scope.getBinding(params[i].node.name);
          if (!binding) return null;
          const refs = [...binding.referencePaths];
          if (!refs.every(isLivePath)) stale = true;
          list.push({ refs, argNode: args[i].node, argPath: args[i] });
        }
        return { list, stale };
      };
      let collected = collectReplacements();
      if (!collected) return;
      if (collected.stale) {
        callee.scope.crawl();
        collected = collectReplacements();
        if (!collected || collected.stale) return;
      }
      const replacements = [];
      for (const { refs, argNode, argPath } of collected.list) {
        if (refs.length > 1) return;
        if (refs.length === 0 && !argPath.isPure()) return;
        replacements.push({ refs, argNode });
      }

      for (const { refs, argNode } of replacements) {
        for (const refPath of refs) {
          if (refPath.removed) continue;
          refPath.replaceWith(types.cloneNode(argNode, true));
        }
      }

      logger.log('栈壳花指令函数还原---', path.toString());
      path.replaceWith(types.cloneNode(retArg.node, true));
      path.skip();
    },
  },
};

module.exports = restoreFlowerFuncSpecial;