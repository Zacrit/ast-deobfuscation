// Electron 主进程：创建窗口、处理文件对话框、调度解混淆 worker
const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');

const APP_TITLE = 'AST 解混淆工作台';
let mainWindow = null;
let activeWorker = null;
let cancelActive = null;

// 无界面冒烟测试：ast-deobfuscation.exe --smoke-test=<result.json>
// 用独立 worker 跑一次合成样本，把结果写入 JSON 文件后退出，用于验证打包产物可用
const smokeArg = process.argv.find((a) => a.startsWith('--smoke-test='));
const uiSmokeArg = process.argv.find((a) => a.startsWith('--ui-smoke-test='));

// 界面冒烟测试：加载真实页面并点击“开始还原”，验证 preload/IPC/worker/渲染全链路
async function runUiSmokeTest(outDir) {
  const fsx = require('fs');
  const pathx = require('path');
  fsx.mkdirSync(outDir, { recursive: true });
  registerIpc();
  createWindow(false);
  const wc = mainWindow.webContents;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = { ok: false, init: null, final: null, error: null };
  try {
    if (wc.isLoading()) await new Promise((resolve) => wc.once('did-finish-load', resolve));
    await sleep(500);
    report.init = await wc.executeJavaScript(`({
      inputLen: document.getElementById('inputCode').value.length,
      stageCards: document.querySelectorAll('.stage-card').length,
      version: document.getElementById('appVersion').textContent,
      status: document.getElementById('statusText').textContent
    })`);
    await wc.executeJavaScript(`document.getElementById('btnRun').click()`);
    for (let i = 0; i < 600; i++) {
      await sleep(100);
      const st = await wc.executeJavaScript(`({
        state: document.getElementById('outputState').textContent,
        outLen: document.getElementById('outputCode').value.length,
        outChars: document.getElementById('outputCode').value,
        status: document.getElementById('statusText').textContent,
        stagesDone: document.querySelectorAll('.stage-card.done').length,
        runHidden: !document.getElementById('runOverlay').classList.contains('show')
      })`);
      if (st.state === '还原完成' || st.state === '还原失败' || st.state === '已取消') {
        report.final = { ...st, outChars: undefined };
        report.outputSample = String(st.outChars || '').slice(0, 400);
        report.ok = st.state === '还原完成' && st.outLen > 0 && st.stagesDone === 16 && st.runHidden;
        break;
      }
    }
    if (!report.final) report.error = 'timeout waiting for result';
    try {
      const img = await wc.capturePage();
      fsx.writeFileSync(pathx.join(outDir, 'ui-smoke.png'), img.toPNG());
    } catch (e) {
      report.captureError = e.message;
    }
  } catch (e) {
    report.error = (e && e.stack) || String(e);
  }
  fsx.writeFileSync(pathx.join(outDir, 'ui-smoke.json'), JSON.stringify(report, null, 2), 'utf8');
  app.exit(report.ok ? 0 : 1);
}

function runSmokeTest(outFile) {
  const sample = [
    'var _arr = ["aGVsbG8=", "d29ybGQ="];',
    '(function (_a, _n) { var _f = function (_i) { while (--_n) _a.push(_a.shift()); }; _f(_a); })(_arr, 1);',
    'var _dec = function (_i, _k) { _i = _i - 0; if (!_dec.once) return "trap"; return _arr[_i]; };',
    'var _obj = { add: function (_x, _y) { return _x + _y; } };',
    'var _v = _dec("0x0", "k");',
    'var _seq = "1|0"["split"]("|"), _idx = 0;',
    'while (true) { switch (_seq[_idx++]) { case "0": var _res = _obj.add(1, 2); continue; case "1": var _first = _v; continue; } break; }',
    'globalThis.__result = { first: _first, res: _res, enc: _obj.add(3, 4) };',
  ].join('\n');

  const worker = new Worker(path.join(__dirname, 'worker.js'), {
    workerData: { source: sample, fileName: 'smoke.js' },
  });
  const stages = [];
  worker.on('message', (msg) => {
    if (msg.type === 'stage') stages.push(msg.info);
    else if (msg.type === 'done') {
      const payload = {
        ok: true,
        codeLength: msg.result.code.length,
        elapsedMs: msg.result.elapsedMs,
        stageCount: stages.length,
        code: msg.result.code,
      };
      fs.writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');
      app.exit(0);
    } else if (msg.type === 'error') {
      fs.writeFileSync(outFile, JSON.stringify({ ok: false, error: msg.message, stack: msg.stack }, null, 2), 'utf8');
      app.exit(1);
    }
  });
  worker.on('error', (e) => {
    try {
      fs.writeFileSync(outFile, JSON.stringify({ ok: false, error: e.message, stack: e.stack }, null, 2), 'utf8');
    } catch (_) {}
    app.exit(1);
  });
}

function createWindow(hidden) {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 920,
    minWidth: 1080,
    minHeight: 720,
    title: APP_TITLE,
    backgroundColor: '#070b16',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!hidden) mainWindow.show();
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (activeWorker) {
      activeWorker.terminate();
      activeWorker = null;
      cancelActive = null;
    }
  });
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    name: APP_TITLE,
    electron: process.versions.electron,
  }));

  ipcMain.handle('dialog:open-file', async () => {
    try {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '打开混淆代码',
        properties: ['openFile'],
        filters: [
          { name: 'JavaScript 文件', extensions: ['js', 'mjs', 'cjs', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      const filePath = res.filePaths[0];
      const content = fs.readFileSync(filePath, 'utf8');
      return { canceled: false, path: filePath, name: path.basename(filePath), content };
    } catch (e) {
      return { canceled: false, error: '读取文件失败：' + e.message };
    }
  });

  ipcMain.handle('dialog:save-file', async (_event, payload) => {
    try {
      const defaultName = (payload && payload.defaultName) || 'result.deobfuscated.js';
      const content = (payload && payload.content) || '';
      const res = await dialog.showSaveDialog(mainWindow, {
        title: '保存还原结果',
        defaultPath: defaultName,
        filters: [{ name: 'JavaScript 文件', extensions: ['js'] }],
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      fs.writeFileSync(res.filePath, content, 'utf8');
      return { canceled: false, path: res.filePath };
    } catch (e) {
      return { canceled: false, error: '保存失败：' + e.message };
    }
  });

  ipcMain.handle('deobfuscate', (event, payload) => {
    return new Promise((resolve) => {
      // 同一时间只保留一个任务
      if (activeWorker) {
        try {
          activeWorker.terminate();
        } catch (_) {}
        if (cancelActive) cancelActive({ ok: false, error: '已取消' });
      }
      const source = payload && payload.source;
      if (typeof source !== 'string' || !source.trim()) {
        resolve({ ok: false, error: '源码为空' });
        return;
      }
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (cancelActive === finishCancel) cancelActive = null;
        resolve(value);
      };
      const finishCancel = (value) => {
        finish(value);
      };
      cancelActive = finishCancel;

      const worker = new Worker(path.join(__dirname, 'worker.js'), {
        workerData: { source, fileName: payload.fileName || 'input.js' },
      });
      activeWorker = worker;

      worker.on('message', (msg) => {
        if (msg.type === 'stage') {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('deobfuscate-stage', { info: msg.info });
          }
        } else if (msg.type === 'done') {
          if (activeWorker === worker) activeWorker = null;
          finish({ ok: true, result: msg.result });
          worker.terminate();
        } else if (msg.type === 'error') {
          if (activeWorker === worker) activeWorker = null;
          finish({ ok: false, error: msg.message || '解混淆失败' });
        }
      });
      worker.on('error', (err) => {
        if (activeWorker === worker) activeWorker = null;
        finish({ ok: false, error: '处理线程异常：' + (err && err.message ? err.message : err) });
      });
      worker.on('exit', (code) => {
        if (activeWorker === worker) activeWorker = null;
        if (!settled) {
          finish({ ok: false, error: code === 0 ? '处理线程提前退出' : '处理线程异常退出（' + code + '）' });
        }
      });
    });
  });

  ipcMain.handle('deobfuscate-cancel', () => {
    if (cancelActive) {
      cancelActive({ ok: false, error: '已取消' });
      cancelActive = null;
    }
    if (activeWorker) {
      const worker = activeWorker;
      activeWorker = null;
      try {
        worker.terminate();
      } catch (_) {}
    }
    return true;
  });
}

if (smokeArg) {
  app.whenReady().then(() => {
    runSmokeTest(smokeArg.slice('--smoke-test='.length));
  });
} else if (uiSmokeArg) {
  app.whenReady().then(() => {
    runUiSmokeTest(uiSmokeArg.slice('--ui-smoke-test='.length));
  });
} else {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
    app.whenReady().then(() => {
      app.setAppUserModelId('com.zacrit.astdeobfuscation');
      Menu.setApplicationMenu(null);
      registerIpc();
      createWindow();
    });
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });
  }
}
