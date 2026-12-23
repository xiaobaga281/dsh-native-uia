# 0.10.10：invoke 回执澄清与 cua API / PTC 类型说明

本轮处理两条反馈：`invoke` 回执像成功但界面无响应；技能文档的 `window.getAccessibilityTree()` 等方法名不在 `getCapabilities().methods` 中，且 `cua` 的 SDK 类型是 `unknown`。

## 1. `invoke` 的 `dispatched:true` 不是“已生效”

根因不在微信或某个按钮，而在 Windows UI Automation 的合同：

- `kernel/cua-windows/native/bin/win-x64`（官方 0.3.0-rc.4 原生助手）的 `AccessibilityActions.ResolveInvoke` 依次尝试 `InvokePattern.Invoke()`、`SelectionItemPattern.Select()`、`TogglePattern.Toggle()`。`Invoke()` 是返回 `void` 的异步请求；Microsoft 的 [Invoke Control Pattern](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-implementinginvoke) 明确要求它立即返回、不阻塞。
- 原生 helper 的 `DesktopExecutor.cs` 在 `act is null` 时返回 `{dispatched:false}`；否则只要 `mta.Invoke(() => { act(); return true; })` 没有抛异常，就 `record(target)` 并返回 `{dispatched:true}`。它没有也不得在调用返回时假定状态已变。
- `listActions` 从 `GetSupportedPatterns` 取的是 provider 自己声明的模式。provider 可以声明 `InvokePattern` 而它的 `Invoke()` 实际无操作（该微信按钮同时显示 `patterns=["Invoke","Value"]`；同窗大量 Group 也声明 `Invoke`）。这是 provider 的实现/声明差距，不能靠名称、窗口或控件类型特判。
- DSH 层 `reportCuaEffect` 已把它投影为 `effectStatus:"dispatched_unverified"`、`next:"verify_expected_effect"`，从来没有把它算 `verified_effect`。问题在于 `dispatched:true` 仍很容易被读成“已经投递成功”，而结果没有把“UIA pattern 接受 ≠ 控件已行动”说清楚。

**本轮修复**：`reportCuaEffect` 在 `invoke` 得到 `dispatched_unverified` 时追加 `note`：pattern 调用返回不等于控件生效，提供者可能宣称 `InvokePattern` 而什么都不做；读新的控件树和截图，若未变不要重复 invoke；普通按钮可在最新树上用 `click(elementId)`（另一条指针输入路径）；结果不确定时不得自动重放。`guidance.js`、`cua-windows/lib/index.js` 和 `computer-use.md` 把普通按钮默认指向 `click(elementId)`，并说明 `listActions` 的声明不是效果证明。

不做“验证失败自动改点 click”：`Invoke()` 是异步的，未观察到变化不能证明没有延迟生效；自动补第二次输入会造成重复提交。这里的通用替代是：新状态确认后的 `click(elementId)`，且不作为自动重放。

## 2. 方法名错配与 `cua` SDK 类型 `unknown`

`cua_run_code` 的全局 `cua` 是 `kernel/cua/lib/bridge.js` 的 JavaScript 对象门面。实际对象含 `cua.getCapabilities/listApps/findApps/getState/getApp`，app 对象含 `getWindows/getWindow/launch/activate/show` 等，window 对象含 `getAccessibilityTree/getScreenshot/click/...`。`cua.getCapabilities().methods` 来自 provider，列的是底层协议操作名（`getState`、`listWindows`、`screenshot` 等），**按设计不是对象门面名**。此前文档没说明这两层，导致按 `methods` 找不到 `window.getAccessibilityTree()`。

- 现在 `cua.getCapabilities()` 增加 `apiMethods: string[]`，直接列出所有对象 API 名；`methods` 保持 provider 原值不变。
- `guidance.js` 和 `computer-use.md` 明确：在 `cua_run_code` 直接用 `cua.listApps()` / `app.getWindows()` / `window.getAccessibilityTree()` / `window.getScreenshot()`，没有 `{method, params}` 包装。只有原始 `tools.cua` 绑定需要单一入参 `{method, params}`，`params` 必需，无参也要 `{}`；它也是 `cua` 对象下面的同一个底层操作层。`cua` 工具描述中也写明了这一点。
- 原始 `tools.cua` 的参数字段 `cua` 在 PTC SDK 中原本确实显示为 `unknown`。定位：`cua` 的 JSON Schema 由 `z.toJSONSchema(requestSchema)` 生成，顶层带 `$schema`、`$defs`，含递归 `$ref`、nullable 的 type 数组、`anyOf`、`minLength`/`minimum`/`multipleOf` 等；宿主 `dsh-tool-registry-ptc` 的 `jsonSchemaToTs` 仅支持严格子集，遇到第一条不支持的 keyword 就 `catch` 返回整段 `'unknown'`。
- 修复：新增 `kernel/cua/lib/ptc-schema.js` 的 `toPtcParameterSchema`，只按形状投影到 PTC 可渲染的子集（含把 `anyOf`/type array 规范为 `oneOf`，递归 JsonValue 引用降为无类型 `JsonValue`）；`kernel/cua/lib/index.js` 的 cua `parameters` 改用它。原 Zod `requestSchema` 仍是 `execute()` 前唯一验证器，未放宽校验。SDK 现在得到 25 个 method 字面量的判别联合（input 7095 字符，systemInput 8998 字符），不再是 `unknown`。

## 验证

- `node scripts/cua-runtime-decision.test.mjs`：通过（invoke note、effectStatus/next、apiMethods）。
- `node scripts/cua-ptc-schema-rc4.test.mjs D:\DSH\resources\app.asar`：通过（原始 schema 仍是 unknown，投影后 25 个方法字面量且 `assertSupportedJsonSchema` / `jsonSchemaToTs` 接受）。
- `node scripts/token-budget.test.mjs`、`node scripts/token-prompt-memory.test.mjs`：通过。
- `$env:DSH_UIA_QA_ASAR='D:\DSH\resources\app.asar'; node scripts/verify.mjs`：**76 项通过，0 项失败**（上一轮 75 项 + 新增的 cua PTC schema 检查）；完整输出见 [verify-after.txt](verify-after.txt)。

限制：未改签名原生 helper 的 `InvokePattern` 调用；`invoke` 仍不自动确认业务效果（`effectStatus` 仍是 `dispatched_unverified`），`note`/guidance 给的是通用的观察与下一输入路径。`apiMethods` 仅加在 `cua_run_code` 的 bridge 能力返回值；底层 `getCapabilities.methods` 不改。
