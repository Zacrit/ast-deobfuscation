// 常量折叠插件
const types = require('@babel/types');
const logger = require('../utils/logger');

// 直接递归节点判断是否包含逗号表达式，比 path.traverse 轻量
function hasSequenceExpression(node) {
  if (!node) return false;
  if (node.type === 'SequenceExpression') return true;
  const keys = types.VISITOR_KEYS[node.type];
  if (!keys) return false;
  for (const key of keys) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const c of child) {
        if (c && hasSequenceExpression(c)) return true;
      }
    } else if (child && hasSequenceExpression(child)) {
      return true;
    }
  }
  return false;
}

function containsSequenceExpression(path) {
  return hasSequenceExpression(path.node);
}

/**
 * 常量折叠：把 1 + 2、!0、~1、+[] 这类「能静态算出结果」的表达式换成字面量。
 * 只处理 BinaryExpression / UnaryExpression，不碰 CallExpression、MemberExpression。
 */
const constantFold = {
  'BinaryExpression|UnaryExpression'(path) {
    // ① 含逗号表达式：跳过，避免吞副作用
    if (containsSequenceExpression(path)) return;

    // ② 一元负号 / void 本身已经是「干净」形态（-123、void 0），跳过
    if (path.isUnaryExpression({ operator: '-' }) || path.isUnaryExpression({ operator: 'void' })) {
      return;
    }

    const { confident, value } = path.evaluate();

    // 算不出来 / 算出来是个函数：跳过
    if (!confident || typeof value === 'function') return;

    // 非有限数字（Infinity、NaN）：跳过，valueToNode 也处理不了
    if (typeof value === 'number' && !Number.isFinite(value)) return;

    logger.log('常量折叠---', path.toString(), '--->', value);
    path.replaceWith(types.valueToNode(value));
    path.skip();
  },
};

module.exports = { constantFold, containsSequenceExpression };