// 旧版草稿（已归档，仅保留作参考；正式流程见 ../main.js 与 ../plugins/）
// 原脚本依赖在项目根目录执行并读写 ./混淆.js -> ./输出.js，直接运行请在项目根目录下使用 node examples/解混淆.js
const fs = require('fs')
const parser = require('@babel/parser');
const traverse = require('@babel/traverse').default;
//生成节点或者替换节点
const t = require('@babel/types');
const { sequenceExpression } = require('@babel/types');
const generator = require("@babel/generator").default;

originalCode = fs.readFileSync("./混淆.js", "utf-8");

const ast = parser.parse(originalCode, {
    sourceType: 'unambiguous', // 自动判断 script/module
});
//先进行判断有没有逗号表达式
function containSequenceExpression(path){
    let found = false;
    path.traverse({
        SequenceExpression(p){
            found = true;
            p.stop();
        }
    });
    return found;
}
/**
 * 常量折叠：把 1 + 2、!0、~1、+[] 这类「能静态算出结果」的表达式换成字面量。
 * 只处理 BinaryExpression / UnaryExpression，不碰 CallExpression、MemberExpression。
 */
const constantFold = {
    'BinaryExpression|UnaryExpression'(path){
        // ① 含逗号表达式：跳过，避免吞副作用
    if (containSequenceExpression(path)) return;
    // ② 一元负号 / void 本身已经是「干净」形态（-123、void 0），跳过
    if (path.isUnaryExpression({ operator: '-' }) || path.isUnaryExpression({ operator: 'void' })) {
      return;
    }
    const { confident, value } = path.evaluate();

    // 算不出来 / 算出来是个函数：跳过
    if (!confident || typeof value === 'function') return;

    // 非有限数字（Infinity、NaN）：跳过，valueToNode 也处理不了
    if (typeof value === 'number' && !Number.isFinite(value)) return;

    console.log('常量折叠---', path.toString(), '--->', value);
    path.replaceWith(t.valueToNode(value));
    path.skip();
    }
}

//要注意逗号表达式不能不能折叠 var result = (sendRequest(), 1 + 2) * 4;
 traverse(ast,{
    ...constantFold
 })

const output = generator(ast,{comments:false}).code;
fs.writeFileSync("输出.js", output);
console.log("[+] 输出完成");