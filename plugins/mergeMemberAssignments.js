const types = require('@babel/types');
const logger = require('../utils/logger');

/**
 * 预处理：成员变量合并
 * var obj = { first: 'gfy' };
 * obj['second'] = 'love';
 * obj.third = 'you';
 * ==>  var obj = { first: 'gfy', second: 'love', third: 'you' };
 *
 * 安全约束（缺一不可）：
 *   1. obj 绑定未被重新赋值；
 *   2. 所有引用都是 obj.key 形式，且没有「读取发生在写入之前」；
 *   3. 赋值语句必须与声明位于同一个语句列表（同一 Program/BlockStatement），
 *      不能把函数体、循环体、条件分支里的赋值提前到声明处执行。
 */
const mergeMemberAssignments = {
  VariableDeclarator(declPath) {
    const id = declPath.get('id');
    const init = declPath.get('init');
    if (!id.isIdentifier() || !init.isObjectExpression()) return;
    if (init.node.properties.some((p) => !types.isObjectProperty(p))) return; // 含展开/方法就不动

    const binding = declPath.scope.getBinding(id.node.name);
    if (!binding || binding.constantViolations.length) return;

    const declStmtPath = declPath.parentPath; // VariableDeclaration
    const declContainer = declStmtPath && declStmtPath.parentPath; // Program / BlockStatement
    if (!declContainer || !(declContainer.isProgram() || declContainer.isBlockStatement())) return;

    const targets = [];
    const readStarts = [];
    let lastWriteEnd = 0;

    for (const refPath of binding.referencePaths) {
      const memberPath = refPath.parentPath;
      // 对象被当作整体使用（传参、整体赋值等）：放弃
      if (!memberPath.isMemberExpression() || refPath.key !== 'object') return;
      const assignPath = memberPath.parentPath;
      const isWrite =
        assignPath.isAssignmentExpression({ operator: '=' }) && memberPath.key === 'left';

      // 读引用：记下位置，稍后校验「所有写都发生在读之前」
      if (!isWrite) {
        readStarts.push(memberPath.node.start);
        continue;
      }

      // 赋值必须是独立语句，且和声明在同一个语句列表里
      const assignStmtPath = assignPath.parentPath; // ExpressionStatement
      if (!assignStmtPath.isExpressionStatement()) return;
      if (!assignStmtPath.parentPath || assignStmtPath.parentPath.node !== declContainer.node) return;
      // 赋值语句必须位于声明之后（避免 var 提升导致的顺序变化）
      if (assignPath.node.start < declPath.node.end) return;

      const prop = memberPath.get('property');
      let key = null;
      if (!memberPath.node.computed && prop.isIdentifier()) key = prop.node.name;
      else if (prop.isStringLiteral() || prop.isNumericLiteral()) key = String(prop.node.value);
      if (key == null) return;

      // 右侧表达式里引用了 obj 自身也会被上面的 readStarts 拦截
      targets.push({
        key,
        value: types.cloneNode(assignPath.node.right, true),
        assignStmtPath,
      });
      lastWriteEnd = Math.max(lastWriteEnd, assignPath.node.end);
    }
    if (!targets.length) return;
    // 如果有读取发生在最后一次成员赋值之前，合并会改变执行顺序，放弃
    if (readStarts.some((s) => s < lastWriteEnd)) return;

    for (const { key, value, assignStmtPath } of targets) {
      const isIdentKey = /^[A-Za-z_$][\w$]*$/.test(key);
      init.node.properties.push(
        types.objectProperty(isIdentKey ? types.identifier(key) : types.stringLiteral(key), value)
      );
      assignStmtPath.remove();
    }
    logger.log('成员变量合并---', id.node.name, '合并了', targets.length, '个属性');
  },
};

module.exports = mergeMemberAssignments;