// 花指令函数还原插件（常规形态）
const types = require('@babel/types');
const logger = require('../utils/logger');

// 返回表达式里如果引用了 this / arguments / super / new.target，说明它依赖调用上下文，不能直接内联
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

// Babel 的 NodePath 可能与当前 AST 脱节（例如祖先节点已被 replaceWith 换掉，但旧绑定缓存里还留着旧路径）。
// 这里逐级检查路径到 Program 的每一层父子链接是否都还对得上，脱节路径不能调用 replaceWith。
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
 * 花指令函数还原（第二步 · 常规形态）：
 * (function (F, t) { return F + t; })(a, b)  ==>  a + b
 * 典型花指令函数体只有一条 return 语句，嵌套结构用 exit 从内向外剥壳。
 *
 * 安全约束：每个形参最多被引用 1 次（否则实参副作用会被重复求值）；
 * 形参引用 0 次时要求实参无副作用（否则副作用被丢弃）。
 */
const restoreFlowerFunc = {
  CallExpression: {
    exit(path) {
      const callee = path.get('callee');
      const args = path.get('arguments');
      if (!callee.isFunctionExpression()) return;
      if (callee.node.async || callee.node.generator) return;
      if (args.some((a) => a.isSpreadElement())) return;

      const params = callee.get('params');
      // 形参、实参数量一致，且不是零参自执行
      if (args.length === 0 || args.length !== params.length) return;
      // 形参必须是简单标识符
      if (!params.every((p) => p.isIdentifier())) return;

      // 函数体只有一条 return，且 return 了一个表达式
      const body = callee.get('body').get('body');
      if (body.length !== 1 || !body[0].isReturnStatement() || !body[0].node.argument) return;
      // 返回表达式不能依赖 this / arguments 等调用上下文
      let retArg = body[0].get('argument');
      if (!isSelfContained(retArg)) return;

      // 先检查：参数引用次数 + 实参纯度
      // 内层花指令函数已在 exit 阶段被替换时，外层函数作用域缓存的 referencePaths 可能指向已被摘除的旧路径，
      // 检测到后重新 crawl 当前函数作用域刷新绑定；刷新后仍不完整则放弃内联。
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
        retArg = body[0].get('argument');
      }

      const replacements = [];
      for (const { refs, argNode, argPath } of collected.list) {
        if (refs.length > 1) return; // 多次引用：替换会重复求值
        if (refs.length === 0 && !argPath.isPure()) return; // 被丢弃的实参不能有副作用
        replacements.push({ refs, argNode });
      }

      // 形参引用 → 实参（注意作用域取 callee.scope，不是 path.scope）
      for (const { refs, argNode } of replacements) {
        for (const refPath of refs) {
          refPath.replaceWith(types.cloneNode(argNode, true));
        }
      }

      logger.log('花指令函数还原---', path.toString());
      path.replaceWith(types.cloneNode(retArg.node, true));
      path.skip();
    },
  },
};

module.exports = restoreFlowerFunc;