// 在独立 worker 线程里运行解混淆，避免大文件解析时阻塞 UI
const { parentPort, workerData } = require('worker_threads');
const { deobfuscate } = require('../lib/deobfuscate');

try {
  const result = deobfuscate(workerData.source, {
    verbose: false,
    filename: workerData.fileName || 'input.js',
    onStage: (info) => parentPort.postMessage({ type: 'stage', info }),
  });
  parentPort.postMessage({ type: 'done', result });
} catch (e) {
  parentPort.postMessage({
    type: 'error',
    message: (e && e.message) || String(e),
    stack: e && e.stack,
  });
}