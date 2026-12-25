// main.js —— 命令行入口：一条龙解混淆
// 用法：node main.js [输入文件] [输出文件] [--verbose]
// 默认输入：./混淆.js；默认输出：./dist/result.js
const fs = require('fs');
const path = require('path');
const logger = require('./utils/logger');
const { deobfuscate } = require('./lib/deobfuscate');

function parseArgs(argv) {
  let input = null;
  let output = null;
  let verbose = false;
  for (const arg of argv) {
    if (arg === '--verbose' || arg === '-v') verbose = true;
    else if (arg.startsWith('--')) throw new Error('未知参数: ' + arg);
    else if (!input) input = arg;
    else if (!output) output = arg;
  }
  return {
    input: path.resolve(input || path.join(__dirname, '混淆.js')),
    output: path.resolve(output || path.join(__dirname, 'dist', 'result.js')),
    verbose,
  };
}

function main() {
  const { input, output, verbose } = parseArgs(process.argv.slice(2));
  logger.setVerbose(verbose);

  const source = fs.readFileSync(input, 'utf8');
  logger.info(`输入: ${input} (${source.length} 字符)`);

  const result = deobfuscate(source, { verbose, filename: output });

  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, result.code);
  logger.info(`完成，输出：${output} (${result.code.length} 字符)，总耗时 ${result.elapsedMs} ms`);
}

try {
  main();
} catch (e) {
  console.error('运行失败：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
}