// 死代码剔除插件（直接操作同一棵 AST，固定点迭代直到不再变化）
const parser = require('@babel/parser');
const generate = require('@babel/generator').default;
const traverse = require('@babel/traverse').default;
const types = require('@babel/types');
const logger = require('../utils/logger');

// 控制流平坦化还原后遗留、且不再被引用的状态顺序表：
//   var _0x123 = "5|0|4|2|3|1"["split"]("|");
// 字面量字符串的 split("|") 不依赖外部状态，可以安全当作无副作用初始化删除。
function isLiteralSplitOrder(node) {
  if (!types.isCallExpression(node)) return false;
  if (node.arguments.length !== 1 || !types.isStringLiteral(node.arguments[0])) return false;
  if (node.arguments[0].value !== '|') return false;
  const callee = node.callee;
  if (!types.isMemberExpression(callee)) return false;
  if (!types.isStringLiteral(callee.object)) return false;
  const prop = callee.property;
  const propName = callee.computed
    ? (types.isStringLiteral(prop) ? prop.value : null)
    : (types.isIdentifier(prop) ? prop.name : null);
  return propName === 'split';
}

// 重新生成并解析一份干净 AST（保留原 File 对象引用，只替换 program），清掉 Babel 残留的旧路径/旧作用域
function refreshAst(ast) {
  const code = generate(ast, { comments: false, jsescOption: { minimal: true } }).code;
  const fresh = parser.parse(code, { sourceType: 'script' });
  ast.program = fresh.program;
}

// 第 1 类：分支 / 不可达语句（只做结构替换，不判断引用关系）
function makeBranchVisitor(onChange) {
  const mark = () => onChange();
  return {
    // ① 恒真/恒假 if：换成存活的那个分支
    IfStatement: {
      exit(path) {
        if (path.removed) return;
        const testPath = path.get('test');
        if (!testPath.isPure()) return; // 测试表达式有副作用就不动
        const truthy = testPath.evaluateTruthy();
        if (truthy !== true && truthy !== false) return;

        logger.log('移除死分支 if---', path.toString().slice(0, 80));
        const keep = truthy ? path.get('consequent') : path.get('alternate');
        if (!keep.node) {
          path.remove();
          mark();
          return;
        }
        const stmts = keep.isBlockStatement() ? keep.node.body : [keep.node];
        if (stmts.length === 1) {
          path.replaceWith(stmts[0]);
        } else if (path.parentPath.isBlockStatement() || path.parentPath.isProgram()) {
          path.replaceWithMultiple(stmts);
        } else {
          path.replaceWith(types.blockStatement(stmts));
        }
        mark();
      },
    },

    // ② 恒定三元：cond ? a : b
    ConditionalExpression: {
      exit(path) {
        const testPath = path.get('test');
        if (!testPath.isPure()) return;
        const truthy = testPath.evaluateTruthy();
        if (truthy !== true && truthy !== false) return;
        logger.log('移除恒定三元---', path.toString().slice(0, 80));
        path.replaceWith(path.get(truthy ? 'consequent' : 'alternate').node);
        mark();
      },
    },

    // ③ return/throw/break/continue 之后的不可达语句
    BlockStatement(path) {
      const body = path.get('body');
      for (let i = 0; i < body.length; i++) {
        const st = body[i];
        if (
          st.isReturnStatement() ||
          st.isThrowStatement() ||
          st.isBreakStatement() ||
          st.isContinueStatement()
        ) {
          // 函数声明会提升，不能当普通死代码删
          const dead = body.slice(i + 1).filter((p) => !p.isFunctionDeclaration());
          if (dead.length) {
            logger.log('移除不可达语句---', dead.map((p) => p.toString().slice(0, 60)).join(' ; '));
            dead.forEach((p) => p.remove());
            mark();
          }
          break;
        }
      }
    },
  };
}

// 第 2 类：没有任何引用的声明（依赖作用域绑定；每轮都在干净 AST 上做）
function makeUnusedVisitor(onChange) {
  const mark = () => onChange();
  return {
    // ④ 没有任何引用的变量声明（初始化表达式必须无副作用）
    VariableDeclarator: {
      exit(path) {
        if (path.removed) return;
        const id = path.get('id');
        if (!id.isIdentifier()) return;
        const binding = path.scope.getBinding(id.node.name);
        if (!binding || binding.referenced || binding.constantViolations.length) return;

        const init = path.get('init');
        if (init.node && !init.isPure() && !isLiteralSplitOrder(init.node)) return; // var x = someCall() 保留

        const parent = path.parentPath; // VariableDeclaration
        if (!parent || parent.removed) return;
        if (parent.parentPath.isExportDeclaration()) return; // export const x = 1 不能拆
        const gp = parent.parentPath;
        if (gp.isForStatement() || gp.isForInStatement() || gp.isForOfStatement()) return;

        logger.log('移除未引用变量---', id.node.name);
        if (parent.node.declarations.length === 1) parent.remove();
        else path.remove();
        mark();
      },
    },

    // ⑤ 没有任何引用的函数声明
    FunctionDeclaration: {
      exit(path) {
        if (path.removed) return;
        const id = path.node.id;
        if (!id) return;
        if (path.parentPath.isExportDeclaration()) return;
        const binding = path.scope.getBinding(id.name);
        // 绑定必须确实指向当前声明节点，避免查到自己函数体内同名空绑定时误删
        if (!binding || binding.path !== path) return;
        if (binding.referenced || binding.constantViolations.length) return;
        logger.log('移除未引用函数---', id.name);
        path.remove();
        mark();
      },
    },
  };
}

/**
 * 死代码剔除入口：直接接收 AST，多轮遍历直到不再产生变化。
 * 每轮拆成「分支替换 → 重新解析 → 未引用声明删除」，避免节点刚被移出 if 块时
 * 在旧作用域缓存上被误判为无人引用而删除。
 */
function eliminateDeadCode(ast, options = {}) {
  const maxRounds = options.maxRounds || 20;
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    traverse(ast, makeBranchVisitor(() => { changed = true; }));
    refreshAst(ast);
    traverse(ast, makeUnusedVisitor(() => { changed = true; }));
    refreshAst(ast);
    if (!changed) break;
  }
  return ast;
}

module.exports = { eliminateDeadCode };