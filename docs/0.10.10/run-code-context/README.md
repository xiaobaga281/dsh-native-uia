# 0.10.10：共享 PTC `run_code` 的 cua 初始化与 Promise 说明

本轮复核 6 条反馈。真实的是：`run_code` 会话的 `cua` 全局与文档入口名不一致；`app.getWindow` 的签名没有写 `Promise<Window>`。其余是正常契约，补齐了说明。

## 1. `run_code` 没有预置 `cua` 全局（真实，根因是两套 PTC 入口）

- DSH 内置 `ptc` 预设只挂一个顶层工具 `run_code`，其他工具进入 PTC SDK 的 `tools.*` 命名空间。`cua_run_code` 是 `kernel/cua/lib/index.js` 的 `installCuaTools` 为非该预设 Agent 另建的私有 PTC 运行时所注册的工具。
- `installCuaTools` 的 `modeOf(agent)` 对 `composedPreset(agent.ctx) === config.agentPreset`（默认 `ptc`）判为 `raw`：它把原来的低层 `cua` 工具注册到该 scope，不创建私有 `cua_run_code` 运行时，也不执行 `globalThis.cua = connectCua(...)` 环境初始化器（该初始化器只在私有 `runtimeCtx.plugin(NodePtcRuntime)` 的 `registerEnvironmentInitializer` 里，见原 3534 行）。
- 所以用户会话只有 `run_code`，没有 `cua` 全局。`rawPrompt` 已附带手动初始化（`await import(<绝对 bridge URL>)` → `connectCua(() => tools.cua)`），但静态 `computer-use.md` 多处写成 `cua_run_code`、`cua_run_code exposes cua object`，`src/toolkit/prompt.js` 也只写 `inside one cua_run_code`，自相矛盾。
- 修复：`installCuaTools` 现在向共享 `ptcRuntime` 注册同名的一次性环境初始化器（`globalThis.cua = (await import(${ptcBridgeUrl})).connectCua(() => tools.cua);`，只在运行时支持且尚无 initializer 时成功），`run_code` 首轮前即可用 `cua`。若共享运行时不可用，原手动初始化文本仍是兜底，并明确显示“本会话是 run_code，不是 cua_run_code”和“bridge.js 属于插件安装，不在会话工作目录，直接 import 所给绝对 URL，不要在工作区搜索”。
- `computer-use.md`、`guidance.js` 的 `getCapabilities` 段和 `src/toolkit/prompt.js` 均改成同时适用于 `cua_run_code`（cua 是预置全局）与共享 `run_code`（先按 provider prompt 初始化）两种入口。

## 2. `app.getWindow(windowId) -> Window` 实际返回 Promise（真实的文档错误）

`kernel/cua/lib/bridge.js` 的 `getWindow` 用 `Promise.reject(...)` / `Promise.resolve(createCuaWindow(...))`，始终返回 Promise。原 `guidance.js` 把它写成 `-> Window`，只在顶部一句 “All methods are async”；用户读签名后会先 `ww = app.getWindow(id)` 再 `ww.getAccessibilityTree()` -> `TypeError: ww.getAccessibilityTree is not a function`。

- 修复：签名改 `app.getWindow(windowId: string) -> Promise<Window>`，并写 `Always await app.getWindow(windowId): like every object method it returns a Promise; an unawaited value is not a Window.` 顶部改为 `All methods are async: every call returns a Promise, so await it even when a signature below looks synchronous.` `computer-use.md` 同步写 `All methods are async: always await them, including app.getWindow(windowId) which returns Promise<Window>`。
- 没有把实现改成同步，也没有改其它 API 的 async 契约；`await app.getWindow(id)` 的原用法不变。

## 3. 其余反馈：正常行为，不需要改接口

- **bridge.js 不在会话工作目录**：它是插件安装文件 `D:\5\新建文件夹\plugins\dsh-native-uia\kernel\cua\lib\bridge.js`，不是任务数据；提示给的是绝对 `file:` URL 且可以直接 import。现在初始化段额外写明“not the session working directory … do not search the workspace for bridge.js”。这不是缺陷，不当工作区文件处理。
- **`getCapabilities()`：`systemInput:false`、`keyboard:['window']`**：这是会话的输入权限设置（`blockSystemInput`）回报，不是能力缺失；窗口级 click/setValue 可用即够用。未改。
- **首次 listApps 只有 DeepSeek Harness、findApps 能搜到并 getApp 自动拉起**：官方行为，`findApps` 是目录搜索（含未运行），`getApp` 默认允许启动；想只选已运行可传 `{runningOnly:true}`。未改。
- **`computer_find` / `computer_wait` / `computer_parse` 不在顶层工具列表**：在 PTC 会话顶层只有 `run_code`，其他都是 SDK 的 `tools.*` 绑定；`computer_use_capability` 是所有组未开启时仍可见的入口，先 `await tools.computer_use_capability({group:"vision"})`（或 `pointer`、`desktop` 等）让该组绑定出现，再 `await tools.computer_find(...)`。这是既有按需可见设计，不是缺失。`computer-use.md` 已把这句写清，避免再误以为只有 `computer_use_capability`。

## 验证

`DSH_UIA_QA_ASAR=D:\DSH\resources\app.asar node scripts/verify.mjs`：**77 项通过，0 项失败**（上一轮 76 + 新增的“共享 PTC run_code 的 cua 初始化与 Promise 返回说明”检查）。`node scripts/cua-runtime-decision.test.mjs`、`node scripts/token-budget.test.mjs`、`node scripts/token-prompt-memory.test.mjs` 通过。完整 verify 输出见 [verify-after.txt](verify-after.txt)。

## 实机复核（2026-12-23 21:10）

通过 `plugin_manager` 对 `include:native-uia` 执行 `set_plugin enabled:true`（`application:"applied"`、`warnings:[]`），无需重启 DSH 进程；随后新开 **PTC 模式** 会话，`request/header` 的顶层工具只有 `run_code`。只调用一次 `run_code`，代码不 import bridge、不调用 `connectCua`，返回：

```text
{ cuaType: 'object' }
{
  systemInput: false,
  keyboard: [ 'window' ],
  methods: 25,
  apiMethods: [ 'app.getWindows', 'app.getWindow' ]
}
{ appCount: 3, appNames: [ 'DeepSeek Harness', 'magpie', 'Doubao' ] }
```

同一会话的 system/message 已显示新提示：“The plugin has installed its one-time bridge initializer, so the `cua` object is ready before the first program”。该次会话 `tool/call` 只有 1 条 `run_code`、无错误。原始记录见 [live-ptc-cua-global.txt](live-ptc-cua-global.txt)。本轮未申请应用授权，未调用 `getWindow`/截图，也未重跑其它实机回归。

改动都在插件工作区；未改 DSH 安装 `app.asar`。权限：共享 ptcRuntime 的初始化为同一环境的运行时注册（与 cua_run_code 私有运行时同源代码），不改变授权/权限模型。该改动已在本机重载并实机通过。
