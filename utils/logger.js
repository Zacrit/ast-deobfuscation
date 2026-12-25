// 统一日志器：默认静默，只累计变更次数；--verbose 时才逐条输出
let verbose = false;
let count = 0;

module.exports = {
  setVerbose(v) {
    verbose = !!v;
  },
  isVerbose() {
    return verbose;
  },
  // 每调用一次代表发生了一次变换（用于固定点收敛判断）
  log(...args) {
    count++;
    if (verbose) console.log(...args);
  },
  // 阶段汇总信息，始终输出
  info(...args) {
    console.log(...args);
  },
  warn(...args) {
    console.warn(...args);
  },
  resetCount() {
    count = 0;
  },
  getCount() {
    return count;
  },
};