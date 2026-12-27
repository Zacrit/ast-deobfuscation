# AST 解混淆（ast-deobfuscation）

基于 Babel AST 的 jsjiami.com.v5 混淆代码还原工具。整条流水线在内存 AST 上依次执行，默认把 `混淆.js` 还原输出到 `dist/result.js`，并在写文件前用 `vm.Script` 做语法校验。

## 快速开始

环境要求：Node.js >= 18（开发环境 Node 22）。

```bash
# 安装依赖（仓库使用 pnpm 锁文件 pnpm-lock.yaml）
pnpm install

# 默认：还原 ./混淆.js -> ./dist/result.js
node main.js
# 或
pnpm start

# 指定输入输出，并打印每一步的详细变换日志
node main.js 输入.js 输出.js --verbose
pnpm run deobfuscate -- 输入.js 输出.js

# 运行测试（单元测试 + 合成样本 / 真实样本端到端）
pnpm test
# 或
node test/run-tests.js
```

## 桌面端 UI（Electron）

除命令行外，项目提供深色主题的 Windows 桌面界面：左侧粘贴/拖入混淆代码，右侧查看还原结果与统计，底部展示 16 个处理阶段的实时进度与耗时。解混淆在独立 `worker_threads` 线程中执行，不阻塞界面；全过程本地离线完成，代码不会上传。

```bash
# 启动桌面界面（开发模式，需要已安装依赖）
pnpm ui

# 仅生成免安装目录 release/win-unpacked 用于快速验证
pnpm ui:dir

# 打包 Windows x64 便携版单文件：release/ast-deobfuscation-1.1.3-portable.exe
pnpm dist:ui
```

> **启动注意**：在部分 Windows 11（如 25H2）环境下，Electron 31 启动时会因 Chromium 沙箱初始化失败直接退出（事件日志异常码 `0x80000003`），需要显式带 `--no-sandbox` 启动。打包目录 `release/` 下已附带 `启动 AST 解混淆工作台.bat` / `.lnk`（自动加 `--no-sandbox` 并使用本地 `user-data` 目录），请优先双击它启动；命令行调用 exe 时也请自行加 `--no-sandbox`。

界面支持：打开文件（Ctrl+O）、拖拽 `.js`/`.txt`、载入内置示例、清空、复制结果、导出 `.js`（Ctrl+S）、`Ctrl+Enter` 开始还原、运行中取消。

打包产物内置无界面冒烟测试，便于验证安装包可用：

```powershell
# 验证核心 worker（写出 JSON 结果）
.\release\ast-deobfuscation-1.1.3-portable.exe --smoke-test="$env:TEMP\smoke.json"
# 验证界面全链路（加载页面、点击还原、截图并写出 JSON）
.\release\ast-deobfuscation-1.1.3-portable.exe --ui-smoke-test="$env:TEMP\ui-smoke"
```

## 处理流程

| 阶段 | 插件 | 作用 |
| --- | --- | --- |
| ① 预处理 | `plugins/mergeMemberAssignments.js` | 把同层语句里的 `obj.k = v` 合并回对象字面量 |
| ②a 常量折叠 | `plugins/constantFold.js` | 折叠可静态求值的二元/一元表达式 |
| ②b 字面量规范化 | `plugins/simplifyLiteral.js` | 还原 `0x/0b/0o`、数字分隔符、`\x`/`\u` 转义 |
| ③ 花指令属性 | `plugins/restoreFlowerString.js` | 对象属性引用还原成字面量 / 自包含函数 |
| ④ 别名还原 | `plugins/restoreAlias.js` | 还原 `var a = b` 形式的标识符别名链 |
| ⑤ 字符串解密 | `plugins/decryptString.js` + `plugins/decrypt.js` | 在 `vm` 沙箱里单独求值解密函数，替换双参解密调用并清理脚手架；支持自动去壳控制台复制的带引号字符串；沙箱内用紧凑单行源码生成，让 `Function.prototype.toString` 格式自校验在原生 `RegExp` 下真实通过（不篡改 `RegExp.prototype.test`），每次调用带超时兜底，超时则跳过并保留脚手架不挂死 |
| ⑥ 二次折叠/花指令 | `constantFold` + `restoreFlowerString` | 处理解密后才能还原的表达式和计算属性键 |
| ⑦ 花指令函数 | `plugins/restoreFlowerFunc.js` | `(function(a,b){return a+b;})(1,2)` 内联为 `1+2` |
| ⑧ 控制流平坦化 | `plugins/restoreControlFlow.js` | 还原 `while(true)+switch("x\|y").split("\|")` 状态机 |
| ⑨ 栈壳花指令函数 | `plugins/restoreFlowerFuncSpecial.js` | 还原带 `try/finally` 与 `stack.push/pop` 的花指令函数 |
| ⑩ 死代码剔除 | `plugins/removeDeadCode.js` | 删除死分支、不可达语句、未引用的纯初始化变量/函数 |
| ⑪ 收尾 | `restoreControlFlow` / `restoreFlowerFunc` / `removeDeadCode` | 重新解析后再跑一轮控制流/花指令/DCE，处理前序清理暴露出的新形态 |
| ⑫ 反调试壳清理 | `plugins/removeAntiDebug.js` | 按结构签名移除 jsjiami 的版本检测/自校验 IIFE、debugger 死循环函数、调用它的定时器与 `encode_version` 标记（总计 16 个阶段） |

## 目录结构

```
.
├── main.js                 # CLI 入口（默认 混淆.js -> dist/result.js）
├── lib/deobfuscate.js      # 核心库：导出 deobfuscate(source, { verbose, onStage, filename })
├── electron/
│   ├── main.js             # Electron 主进程：窗口、文件对话框、worker 调度、冒烟测试入口
│   ├── preload.js          # 预加载脚本：contextBridge 暴露受控 API
│   ├── worker.js           # worker_threads 中运行解混淆并上报阶段进度
│   └── renderer/
│       ├── index.html      # 界面结构（输入/输出双栏 + 16 阶段流水线）
│       ├── styles.css      # 深色主题样式
│       └── app.js          # 界面交互逻辑
├── 混淆.js                  # 示例输入样本
├── plugins/
│   ├── decrypt.js          # 从 AST 提取字符串数组 + 轮转次数 + 解密函数，在 vm 沙箱求值
│   ├── decryptString.js    # 字符串解密替换与脚手架清理
│   ├── constantFold.js
│   ├── simplifyLiteral.js
│   ├── mergeMemberAssignments.js
│   ├── restoreAlias.js
│   ├── restoreFlowerString.js
│   ├── restoreFlowerFunc.js
│   ├── restoreFlowerFuncSpecial.js
│   ├── restoreControlFlow.js
│   ├── removeDeadCode.js
│   └── removeAntiDebug.js  # 清理 jsjiami 反调试/版本检测壳
├── utils/logger.js         # 日志与变换计数（默认静默，--verbose 逐条打印）
├── test/run-tests.js       # 单元测试 + 端到端回归测试
├── examples/解混淆.js       # 旧版草稿脚本（已归档，仅作参考）
├── release/                # 打包产物（git 忽略）
└── dist/result.js          # 默认 CLI 产物（git 忽略）
```

## 语义安全约束

各插件只在能够确认语义等价时才改写，不确定的情况一律跳过：

- `mergeMemberAssignments`：只合并与 `var obj = {...}` 同一语句列表、位于声明之后、且所有读取都在最后一次写入之后的成员赋值；函数体/循环体里的赋值不提升。
- `restoreAlias`：替换前校验引用处解析到的绑定仍是原绑定，同名变量遮蔽时不替换；目标变量在作用域内被重新赋值时跳过内联（避免 `var t = a; a = b; b = t;` 被错误展开成 `a = b; b = a;`）；带环检测。
- `restoreFlowerString`：只还原原始字面量；函数值需无 `this` / `arguments` / `super` / 自由变量，且只能出现在直接调用位置；数组/对象/正则等共享状态不还原；写入目标（赋值左值、自增、`delete`、解构目标）不替换。
- `restoreFlowerFunc` / `restoreFlowerFuncSpecial`：每个形参最多引用一次；引用 0 次时实参必须无副作用；带 `this`/`arguments` 等不内联；栈壳变体要求 `finally` 为 `stack.pop()`、push/var 初始化纯表达式、`return` 不引用栈。参数绑定路径若因内层先替换而过期，会先重新 crawl 作用域校验路径存活。
- `restoreControlFlow`：仅处理 `while(true)` + 单层 `switch(seq[i++])`；校验计数器初始为 0 且只在判别式自增、case 无 `default`/重复键/fallthrough、无带标签跳转或跳出外层循环的嵌套 continue/break、状态表与 case 完全匹配。
- `removeDeadCode`：常量条件要求判定表达式无副作用；保留函数声明提升；每轮拆成「分支替换 → 重新解析 → 删除未引用声明」，避免刚移出 `if` 块的函数声明被旧作用域缓存误删；额外识别并删除控制流还原后遗留、且无人引用的字符串 `.split("|")` 状态顺序表。最终生成前还会把语句位置上的逗号表达式拆成独立语句，提升可读性。
- `removeAntiDebug`：只在 Program 顶层按签名删除反调试代码——body 含 `jsjiami.com` / `删除版本号` 标记的 IIFE、同时含 `debugger` + 死循环 + 自递归调用的函数、调用该函数的 `setInterval`/`setTimeout`、`encode_version` 版本号声明与赋值；普通函数、业务定时器和其他 `debugger` 语句不受影响。

## 测试

`node test/run-tests.js` 共 34 项用例，覆盖各插件的正反例，以及：

- 合成样本端到端：CLI 跑完后在 `vm` 中执行产物，校验解密结果、花指令内联、控制流顺序与函数调用结果。
- 真实样本 `混淆.js` 端到端：产物从 973,201 字符降到约 12.6 万字符，4103 个 `_0x56ae(...)` 全部还原并清理脚手架，反调试壳已移除；在 `vm` 中整段执行完整产物（不截断）后验证 JSEncrypt 公钥加密/私钥解密 roundtrip 一致。

## 已知限制

- jsjiami 的**反调试 / 版本检测壳**由 `removeAntiDebug` 按结构签名清理；若样本是未知变体（签名不匹配）则不会删除，产物整段执行仍可能触发自检递归（无限递归 / `while(true){}`），此时可检查输出尾部并手工移除或补充签名规则。
- `decryptString` 依赖 `vm` 中构造的解密器结构（顶层字符串数组 + 轮转 IIFE + 双字面量参数的解密函数）；样本结构不符时会跳过并保留原脚手架，属于安全降级。
- 输出前只做 `vm.Script` 语法编译校验，不执行混淆代码。
