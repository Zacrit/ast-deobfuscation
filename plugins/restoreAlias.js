// 标识符别名还原
const types = require('@babel/types');
const logger = require('../utils/logger');

/**
 * 标识符别名还原：var aliasOne = decrypt; var aliasTwo = aliasOne; ...
 * 递归把整条别名链上的引用统一换回最原始的名字。
 *
 * 作用域安全：只有「在引用位置解析 init.name 得到的就是声明处那个绑定」时才替换，
 * 否则说明中途被局部变量遮蔽，替换会改变语义，跳过该引用。
 */
function solveIdentifierName(path, visiting) {
  const id = path.node.id;
  const init = path.node.init;

  // 只处理 `var a = b` 且两边都是标识符的情况
  if (!types.isIdentifier(id) || !types.isIdentifier(init)) return;
  if (visiting.has(path.node)) return; // 防止别名环导致无限递归

  const binding = path.scope.getBinding(id.name);
  if (!binding || binding.constantViolations.length !== 0) return;

  const initName = init.name;
  const originalInitBinding = path.scope.getBinding(initName); // 全局变量时可能为 undefined

  // 目标变量在作用域内被重新赋值时不能内联：
  //   var t = a; a = b; b = t;  → 直接换成 a 会变成 a = b; b = a;，丢掉交换语义。
  // 这里保守要求目标绑定没有任何赋值操作，否则跳过该别名。
  if (originalInitBinding && originalInitBinding.constantViolations.length !== 0) return;

  visiting.add(path.node);

  // ① 先递归处理「把当前别名再赋给下一层别名」的声明
  for (const referencePath of [...binding.referencePaths]) {
    if (referencePath.removed) continue;
    const parentPath = referencePath.parentPath;
    if (parentPath.isVariableDeclarator() && referencePath.key === 'init') {
      solveIdentifierName(parentPath, visiting);
    }
  }

  // ② 递归回来之后重新取引用（引用可能已经被换过一轮），再统一换成原名
  const bindingAfter = path.scope.getBinding(id.name);
  if (!bindingAfter) return;

  let replaced = 0;
  for (const referencePath of [...bindingAfter.referencePaths]) {
    if (referencePath.removed || !referencePath.isIdentifier()) continue;
    // 已经被当前轮改写过（绑定缓存里仍是旧路径对象），不重复替换
    if (referencePath.node.name === initName) continue;

    // 引用处若解析到别的绑定（被同名局部变量遮蔽），替换会出错
    const resolved = referencePath.scope.getBinding(initName);
    if (resolved !== originalInitBinding) continue;

    referencePath.replaceWith(types.cloneNode(init));
    replaced++;
  }
  if (replaced > 0) {
    logger.log('标识符别名还原---', id.name, '--->', initName, `(${replaced} 处)`);
  }
  visiting.delete(path.node);
}

const restoreAlias = {
  VariableDeclarator(path) {
    solveIdentifierName(path, new Set());
  },
};

module.exports = restoreAlias;