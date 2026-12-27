// 渲染进程逻辑：文件读写、调用解混淆 worker、展示阶段进度与结果
const $ = (id) => document.getElementById(id);

const STAGES = [
  { key: '1. mergeMemberAssignments', name: '成员赋值合并', desc: '合并同层 obj.k = v' },
  { key: '2a. constantFold', name: '常量折叠', desc: '折叠静态表达式' },
  { key: '2b. simplifyLiteral', name: '字面量规范化', desc: '进制 / Unicode 转义' },
  { key: '3. restoreFlowerString', name: '花指令属性还原', desc: '对象属性 → 字面量 / 函数' },
  { key: '4. restoreAlias', name: '别名还原', desc: '还原标识符别名链' },
  { key: '5. decryptString', name: '字符串解密', desc: '沙箱求值并清理解密脚手架' },
  { key: '6a. constantFold', name: '二次常量折叠', desc: '解密后的常量折叠' },
  { key: '6b. restoreFlowerString', name: '二次属性还原', desc: '计算属性键二次还原' },
  { key: '7. restoreFlowerFunc', name: '花指令函数内联', desc: '常规壳函数内联' },
  { key: '8. restoreControlFlow', name: '控制流还原', desc: 'while-switch 状态机还原' },
  { key: '9. restoreFlowerFuncSpecial', name: '栈壳花指令还原', desc: 'try/finally + push/pop 壳' },
  { key: '10. removeDeadCode', name: '死代码剔除', desc: '死分支 / 不可达 / 未引用' },
  { key: '11. restoreControlFlow', name: '收尾控制流还原', desc: '清理后再次还原' },
  { key: '11b. restoreFlowerFunc', name: '收尾花指令内联', desc: '清理后再次内联' },
  { key: '12. removeDeadCode', name: '收尾死代码剔除', desc: '固定点收敛' },
  { key: '13. removeAntiDebug', name: '反调试壳清理', desc: '移除自校验 / debugger / 定时器壳' },
];

const SAMPLE_CODE = [
  'var encode_version = "jsjiami.com.v5";',
  'var _arr = ["aGVsbG8=", "d29ybGQ="];',
  '(function (_a, _n) { var _f = function (_i) { while (--_n) _a.push(_a.shift()); }; _f(_a); })(_arr, 1);',
  'var _dec = function (_i, _k) { _i = _i - 0; if (!_dec.once) return "trap"; return _arr[_i]; };',
  'var _obj = { add: function (_x, _y) { return _x + _y; }, tag: "ok" };',
  'var _v = _dec("0x0", "k");',
  'var _seq = "1|0"["split"]("|"), _idx = 0;',
  'while (true) { switch (_seq[_idx++]) { case "0": var _res = _obj.add(1, 2); continue; case "1": var _first = _v; continue; } break; }',
  'globalThis.__result = { first: _first, res: _res, v: _v, enc: _obj.add(3, 4) };',
].join('\n');

const state = {
  running: false,
  hasOutput: false,
  fileName: '',
  unsubscribeStage: null,
};

const els = {
  input: $('inputCode'),
  output: $('outputCode'),
  inputPanel: $('inputPanel'),
  inputFileChip: $('inputFileChip'),
  inputMeta: $('inputMeta'),
  outputState: $('outputState'),
  outputMeta: $('outputMeta'),
  outputHint: $('outputHint'),
  statIn: $('statIn'),
  statOut: $('statOut'),
  statRatio: $('statRatio'),
  statTime: $('statTime'),
  btnRun: $('btnRun'),
  btnCancel: $('btnCancel'),
  btnOpen: $('btnOpen'),
  btnSave: $('btnSave'),
  btnSaveTop: $('btnSaveTop'),
  btnCopy: $('btnCopy'),
  btnSample: $('btnSample'),
  btnClear: $('btnClear'),
  stageList: $('stageList'),
  pipelineMeta: $('pipelineMeta'),
  progressBar: $('progressBar'),
  runOverlay: $('runOverlay'),
  runStageName: $('runStageName'),
  runStageHint: $('runStageHint'),
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  toastHost: $('toastHost'),
  appVersion: $('appVersion'),
};

function fmtNum(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function fmtDuration(ms) {
  if (ms == null) return '—';
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms';
}

function countLines(text) {
  if (!text) return 0;
  return text.split('\n').length;
}

function renderStages() {
  els.stageList.innerHTML = '';
  STAGES.forEach((st, i) => {
    const card = document.createElement('div');
    card.className = 'stage-card';
    card.dataset.key = st.key;
    card.title = `${st.key} · ${st.desc}`;
    card.innerHTML =
      `<div class="sc-index"><span>${String(i + 1).padStart(2, '0')}</span><span class="sc-dot"></span></div>` +
      `<div class="sc-name">${st.name}</div>` +
      `<div class="sc-meta">等待运行</div>`;
    els.stageList.appendChild(card);
  });
  els.pipelineMeta.textContent = `共 ${STAGES.length} 个阶段 · 点击“开始还原”运行`;
}

function stageEl(key) {
  return els.stageList.querySelector(`.stage-card[data-key="${CSS.escape(key)}"]`);
}

function resetStages() {
  els.stageList.querySelectorAll('.stage-card').forEach((c) => {
    c.classList.remove('active', 'done');
    c.querySelector('.sc-meta').textContent = '等待运行';
  });
  els.progressBar.style.width = '0%';
  els.pipelineMeta.textContent = `共 ${STAGES.length} 个阶段 · 点击“开始还原”运行`;
}

function setActiveStage(key) {
  els.stageList.querySelectorAll('.stage-card').forEach((c) => c.classList.remove('active'));
  const el = stageEl(key);
  if (el) {
    el.classList.add('active');
    el.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
  }
}

function markStageDone(info, index) {
  const el = stageEl(info.label);
  if (!el) return;
  el.classList.remove('active');
  el.classList.add('done');
  const meta = el.querySelector('.sc-meta');
  meta.textContent = `${info.changes} 处 · ${info.ms} ms`;
  const pct = Math.min(100, Math.round(((index + 1) / STAGES.length) * 100));
  els.progressBar.style.width = pct + '%';
  const next = STAGES[index + 1];
  if (next) setActiveStage(next.key);
}

function updateInputMeta() {
  const text = els.input.value;
  els.inputMeta.textContent = `${fmtNum(text.length)} 字符 · ${fmtNum(countLines(text))} 行`;
}

function updateOutputMeta() {
  const text = els.output.value;
  els.outputMeta.textContent = `${fmtNum(text.length)} 字符 · ${fmtNum(countLines(text))} 行`;
}

function setStatus(kind, text) {
  els.statusDot.className = 'status-dot' + (kind ? ' ' + kind : '');
  els.statusText.textContent = text;
}

function toast(message, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast' + (kind ? ' ' + kind : '');
  t.textContent = message;
  els.toastHost.appendChild(t);
  setTimeout(() => {
    t.style.transition = 'opacity .25s ease, transform .25s ease';
    t.style.opacity = '0';
    t.style.transform = 'translateY(6px)';
    setTimeout(() => t.remove(), 260);
  }, 2600);
}

function setOutputEnabled(enabled) {
  state.hasOutput = enabled && !!els.output.value;
  els.btnCopy.disabled = !state.hasOutput;
  els.btnSave.disabled = !state.hasOutput;
  els.btnSaveTop.disabled = !state.hasOutput;
}

function setInputContent(content, name) {
  els.input.value = content;
  state.fileName = name || '';
  els.inputFileChip.textContent = name || '粘贴的代码';
  updateInputMeta();
  clearOutput();
}

function clearOutput() {
  els.output.value = '';
  updateOutputMeta();
  els.outputState.textContent = '等待运行';
  els.statIn.textContent = '—';
  els.statOut.textContent = '—';
  els.statRatio.textContent = '—';
  els.statTime.textContent = '—';
  els.outputHint.textContent = '结果仅在内存中处理，不会上传任何数据';
  resetStages();
  setOutputEnabled(false);
}

function setRunning(running) {
  state.running = running;
  els.btnRun.disabled = running;
  els.btnRun.style.display = running ? 'none' : 'inline-flex';
  els.btnCancel.style.display = running ? 'inline-flex' : 'none';
  els.runOverlay.classList.toggle('show', running);
  els.btnOpen.disabled = running;
  els.btnSample.disabled = running;
  els.btnClear.disabled = running;
}

async function openFile() {
  if (state.running) return;
  try {
    const res = await window.astApi.openFile();
    if (!res || res.canceled) return;
    if (res.error) {
      toast(res.error, 'error');
      return;
    }
    if (res.content.length > 20 * 1024 * 1024) {
      toast('文件超过 20 MB，处理时间可能较长', 'error');
    }
    setInputContent(res.content, res.name);
    setStatus('', `已载入 ${res.name}`);
    toast(`已载入 ${res.name}`, 'ok');
  } catch (e) {
    toast('打开文件失败：' + (e && e.message ? e.message : e), 'error');
  }
}

async function loadDroppedFile(file) {
  if (!file || state.running) return;
  try {
    if (file.size > 30 * 1024 * 1024) {
      toast('文件过大（超过 30 MB），请拆分后再试', 'error');
      return;
    }
    const text = await file.text();
    setInputContent(text, file.name);
    setStatus('', `已载入 ${file.name}`);
    toast(`已载入 ${file.name}`, 'ok');
  } catch (e) {
    toast('读取文件失败：' + (e && e.message ? e.message : e), 'error');
  }
}

function loadSample() {
  setInputContent(SAMPLE_CODE, '内置示例.js');
  setStatus('', '已载入内置示例，点击「开始还原」体验');
}

async function runDeobfuscate() {
  if (state.running) return;
  const source = els.input.value;
  if (!source.trim()) {
    toast('请先打开文件或粘贴混淆代码', 'error');
    els.input.focus();
    return;
  }
  clearOutput();
  setRunning(true);
  resetStages();
  setStatus('running', '正在还原…');
  els.outputState.textContent = '处理中';
  els.runStageName.textContent = '正在解析 AST…';
  els.runStageHint.textContent = `输入 ${fmtNum(source.length)} 字符`;
  setActiveStage(STAGES[0].key);

  let doneIdx = 0;
  const unsub = window.astApi.onStage((payload) => {
    if (!payload || !payload.info) return;
    const info = payload.info;
    const idx = STAGES.findIndex((s) => s.key === info.label);
    if (idx >= 0) {
      doneIdx = Math.max(doneIdx, idx + 1);
      markStageDone(info, idx);
      const next = STAGES[idx + 1];
      els.runStageName.textContent = `已完成：${STAGES[idx].name}`;
      els.runStageHint.textContent = next ? `下一阶段：${next.name}` : '正在生成结果…';
    }
  });
  state.unsubscribeStage = unsub;

  try {
    const res = await window.astApi.deobfuscate({
      source,
      fileName: state.fileName || 'input.js',
    });
    if (!res || !res.ok) {
      throw new Error((res && res.error) || '未知错误');
    }
    els.output.value = res.result.code;
    updateOutputMeta();
    // 以核心返回的完整阶段列表兜底，避免个别进度事件晚到导致卡片停在“等待运行”
    (res.result.stages || []).forEach((info) => {
      const el = stageEl(info.label);
      if (!el) return;
      el.classList.remove('active');
      el.classList.add('done');
      el.querySelector('.sc-meta').textContent = `${info.changes} 处 · ${info.ms} ms`;
    });
    els.stageList.querySelectorAll('.stage-card').forEach((c) => c.classList.remove('active'));
    els.outputState.textContent = '还原完成';
    els.statIn.textContent = fmtNum(source.length);
    els.statOut.textContent = fmtNum(res.result.code.length);
    const ratio = source.length ? Math.max(0, (1 - res.result.code.length / source.length) * 100) : 0;
    els.statRatio.textContent = ratio.toFixed(1) + '%';
    els.statTime.textContent = fmtDuration(res.result.elapsedMs);
    els.progressBar.style.width = '100%';
    els.outputHint.textContent = '已通过语法校验，可直接复制或导出';
    setOutputEnabled(true);
    setStatus('success', `还原完成 · ${res.result.code.length.toLocaleString('zh-CN')} 字符 · ${fmtDuration(res.result.elapsedMs)}`);
    toast('还原完成', 'ok');
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (/取消|cancel/i.test(msg)) {
      setStatus('', '已取消');
      els.outputState.textContent = '已取消';
      toast('已取消本次还原');
    } else {
      setStatus('error', '还原失败');
      els.outputState.textContent = '还原失败';
      els.outputHint.textContent = '执行失败，请检查输入代码是否为合法 JS';
      toast('还原失败：' + msg, 'error');
    }
  } finally {
    if (state.unsubscribeStage) {
      state.unsubscribeStage();
      state.unsubscribeStage = null;
    }
    setRunning(false);
    els.runOverlay.classList.remove('show');
  }
}

async function cancelRun() {
  if (!state.running) return;
  try {
    await window.astApi.cancel();
  } catch (_) {}
}

async function copyOutput() {
  if (!els.output.value) return;
  try {
    await navigator.clipboard.writeText(els.output.value);
    toast('已复制到剪贴板', 'ok');
  } catch (_) {
    els.output.select();
    try {
      document.execCommand('copy');
      toast('已复制到剪贴板', 'ok');
    } catch (e) {
      toast('复制失败，请手动选择复制', 'error');
    }
    window.getSelection().removeAllRanges();
  }
}

async function saveOutput() {
  if (!els.output.value) return;
  const base = (state.fileName || 'result.js').replace(/\.[^.]+$/, '');
  try {
    const res = await window.astApi.saveFile({
      defaultName: base + '.deobfuscated.js',
      content: els.output.value,
    });
    if (!res || res.canceled) return;
    if (res.error) {
      toast(res.error, 'error');
      return;
    }
    els.outputHint.textContent = '已保存：' + res.path;
    toast('已保存到 ' + res.path, 'ok');
  } catch (e) {
    toast('保存失败：' + (e && e.message ? e.message : e), 'error');
  }
}

function bindEvents() {
  els.btnOpen.addEventListener('click', openFile);
  els.btnSample.addEventListener('click', loadSample);
  els.btnClear.addEventListener('click', () => {
    if (state.running) return;
    setInputContent('', '');
    setStatus('', '就绪');
  });
  els.btnRun.addEventListener('click', runDeobfuscate);
  els.btnCancel.addEventListener('click', cancelRun);
  els.btnCopy.addEventListener('click', copyOutput);
  els.btnSave.addEventListener('click', saveOutput);
  els.btnSaveTop.addEventListener('click', saveOutput);

  els.input.addEventListener('input', () => {
    updateInputMeta();
    if (!state.fileName) els.inputFileChip.textContent = els.input.value ? '粘贴的代码' : '未选择文件';
  });
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const start = els.input.selectionStart;
      const end = els.input.selectionEnd;
      els.input.setRangeText('  ', start, end, 'end');
      updateInputMeta();
    }
  });

  // 拖拽文件
  let dragDepth = 0;
  const panel = els.inputPanel;
  panel.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (state.running) return;
    dragDepth++;
    panel.classList.add('dragging');
  });
  panel.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  panel.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) panel.classList.remove('dragging');
  });
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    panel.classList.remove('dragging');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadDroppedFile(file);
  });
  // 防止拖到窗口其它地方时被浏览器打开
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  window.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key === 'Enter') {
      e.preventDefault();
      runDeobfuscate();
    } else if (ctrl && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      openFile();
    } else if (ctrl && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (state.hasOutput) saveOutput();
    }
  });
}

async function init() {
  renderStages();
  bindEvents();
  try {
    const info = await window.astApi.getAppInfo();
    if (info && info.version) els.appVersion.textContent = 'v' + info.version;
  } catch (_) {}
  loadSample();
  updateInputMeta();
  updateOutputMeta();
}

init();
