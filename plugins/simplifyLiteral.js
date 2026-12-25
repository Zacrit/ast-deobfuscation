// 进制与 Unicode 编码转换插件
const types = require('@babel/types');
const logger = require('../utils/logger');

// \x41 / \u0061 / \u{61} 这类转义在 raw 里是以「反斜杠 + x/u」的形式保存的
const ESCAPE_RE = /\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]+\})/;

/**
 * 进制与 Unicode 转义规范化：
 *   0x240 -> 576、0b1010 -> 10、0o17 -> 15、1_000 -> 1000
 *   "\u0067\u0066\u0079" -> "gfy"
 * 只处理「写法」不改语义：数字取 node.value，字符串取 node.value。
 */
const simplifyLiteral = {
  NumericLiteral(path) {
    const raw = path.node.extra && path.node.extra.raw;
    if (!raw) return;
    if (/^0[obx]/i.test(raw) || raw.includes('_')) {
      logger.log('进制还原---', raw, '--->', path.node.value);
      path.replaceWith(types.numericLiteral(path.node.value));
    }
  },

  StringLiteral(path) {
    const raw = path.node.extra && path.node.extra.raw;
    if (!raw) return;
    if (ESCAPE_RE.test(raw)) {
      logger.log('Unicode 还原---', raw, '--->', JSON.stringify(path.node.value));
      path.replaceWith(types.stringLiteral(path.node.value));
    }
  },
};

module.exports = simplifyLiteral;