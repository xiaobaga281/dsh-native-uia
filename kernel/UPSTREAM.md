# 内嵌内核来源与改动

`kernel/` 包含 DSH 官方电脑操控包的 MIT 授权源码副本：`@deepseek-ai/dsh-cua`、`@deepseek-ai/dsh-cua-windows`、`@deepseek-ai/dsh-computer-use` 及其随附的 `zod`。开发依赖固定为 `0.3.0-rc.4`。四份原始 `LICENSE` 与 `kernel/cua/assets/computer-use.md` 一并保留。

## 当前扩展原则

御屏只扩展通用能力：同窗元素操作、窗口读取、OCR/标注、截图、等待、并行填字、多路后台指针和独立弹窗。生产路径不启用自定义场景栅栏，不按微信或其他应用名称、类名、窗口标题或附件类型分流。

官方授权、撤销、系统输入权限、原生输入回执和错误语义保持为基线。御屏增益层只在对应能力被显式启用时工作，不替代官方 `cua` 工具，也不改变其原生协议。

## 本地文件

与桌面版 `0.3.0-rc.4` 中对应源码逐字节对照，以下 7 个源码/技能文件不同；原生分发物另列于后，不混入此计数。

- `kernel/cua/lib/index.js` — 保留内嵌模块引用，增加增益层可选的 `beforeDispatch` / `afterDispatch` 扩展点、额外观察授权、紧急停止和本地化输入权限文案；使用轻量 `sceneLedger` 仅做同窗/跨窗并发写通道协调，并移除已退役的旧场景栅栏与表单探针分支；并行填字按精确窗口绑定复用有界、空闲回收的私有原生输入通道（`parkedInputChannels`），撤销、失败或释放时关闭；会话授权 identity 保留原生 `windows.executablePath` 属性作为 WGC 新鲜帧的进程映像校验输入（仍由原生助手复核，不改变授权决定）；cua 工具参数用 PTC 可渲染的 JSON Schema 子集提供类型，原 Zod 解析仍是唯一执行前验证。`invoke` 的未验证回执带 `note` 说明；共享 `ptcRuntime` 也注册 `globalThis.cua = connectCua(() => tools.cua)` 环境初始化器，并修正 `run_code` 的 raw prompt。
- `kernel/cua/lib/guidance.js` — 对齐 `0.3.0-rc.4` 原生提示基线，清理已退役的旧场景字段（`withScene` / `scene.next` / `verifiedAction`）并保持御屏 `click(id)`、`runningOnly`、`waitForTree` 与回执语义一致；说明 `getCapabilities().methods` 是底层操作名、`apiMethods` 才是对象 API 名，并明确 invoke 的 UIA pattern 声明不保证生效、普通按钮优先 click；标注 `app.getWindow` 返回 `Promise<Window>`、所有方法要 await，并说明共享 `run_code` 入口。
- `kernel/cua/lib/bridge.js` — 指向内嵌 `zod`，保留程序桥对象投影、轻量 `effectStatus`/`next` 与 `waitForTree`/`waitForWindows`；`getCapabilities()` 返回 `apiMethods` 列出对象 API 名（`methods` 仍为底层操作）；JS 窗口方法 `revealListItem` 复用原生读树和滚轮，使用新树的完整性标记、条目标识和裁剪后几何来确认定位稳定；快照过期时只有限补读，不重发滚轮。普通读树返回格式和原生请求接口不变。
- `kernel/cua/lib/ptc-schema.js` — 把 Zod 的 JSON Schema 投影为 PTC SDK 类型渲染器支持的子集（去 `$schema`/`$defs`/`$ref`/约束关键词，`anyOf`/type array 转 `oneOf`）；仅用于模型类型文本，执行前校验仍用原 Zod schema。
- `kernel/cua/lib/native-client.js` — 把底层失败文本保留在错误消息中，便于定位原生连接问题；不改变协议、授权或回执判定。
- `kernel/cua-windows/lib/index.js` — 指向内嵌依赖，增加 Windows 助手加载、诊断、并发写通道 `yupingSceneLedger`、`createInputChannel` 与御屏扩展点接线；invoke 的方法说明补充“宣称支持 InvokePattern 不代表生效”。
- `kernel/cua/assets/computer-use.md` — 改写为御屏通用操控说明。

其余随附的 JS 模块与桌面版对应文件字节一致。未使用的上游入口和测试未纳入本目录。

Windows 原生助手单独对照：本目录内的 25 个 EXE/DLL 均与随附 `cua-helper.json`（rc.4，提交 `63fc956`）中的 SHA-256 一致；`dsh-cua-windows.exe.config` 与清单原件仅换行不同。桌面安装包是另一份同版本分发物，没有这份独立清单；其 11 个 PE 文件（含助手 EXE）与插件所附版本的哈希不同，不应声称两个制品逐字节相同。本次能力改进没有改写这些原生文件或它们的协议。
