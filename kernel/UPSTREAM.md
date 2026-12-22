# 内嵌内核来源与改动

`kernel/` 包含 DSH 官方电脑操控包的 MIT 授权源码副本：`@deepseek-ai/dsh-cua`、`@deepseek-ai/dsh-cua-windows`、`@deepseek-ai/dsh-computer-use` 及其随附的 `zod`。开发依赖固定为 `0.3.0-rc.4`。四份原始 `LICENSE` 与 `kernel/cua/assets/computer-use.md` 一并保留。

## 当前扩展原则

御屏只扩展通用能力：同窗元素操作、窗口读取、OCR/标注、截图、等待、并行填字、多路后台指针和独立弹窗。生产路径不启用自定义场景栅栏，不按微信或其他应用名称、类名、窗口标题或附件类型分流。

官方授权、撤销、系统输入权限、原生输入回执和错误语义保持为基线。御屏增益层只在对应能力被显式启用时工作，不替代官方 `cua` 工具，也不改变其原生协议。

## 本地文件

Six files intentionally differ from their upstream copies:

- `kernel/cua/lib/index.js` — 保留内嵌模块引用，增加增益层可选的 `beforeDispatch` / `afterDispatch` 扩展点、额外观察授权、紧急停止和本地化输入权限文案；使用轻量 `sceneLedger` 仅做同窗/跨窗并发写通道协调，并移除已退役的旧场景栅栏与表单探针分支；并行填字按精确窗口绑定复用有界、空闲回收的私有原生输入通道（`parkedInputChannels`），撤销、失败或释放时关闭；会话授权 identity 保留原生 `windows.executablePath` 属性作为 WGC 新鲜帧的进程映像校验输入（仍由原生助手复核，不改变授权决定）。
- `kernel/cua/lib/guidance.js` — 对齐 `0.3.0-rc.4` 原生提示基线，清理已退役的旧场景字段（`withScene` / `scene.next` / `verifiedAction`）并保持御屏 `click(id)`、`runningOnly`、`waitForTree` 与回执语义一致。
- `kernel/cua/lib/bridge.js` — 指向内嵌 `zod`，保留程序桥对象投影、轻量 `effectStatus`/`next` 扩展字段与 `waitForTree`/`waitForWindows`；移除已退役的 `scene`/`withScene` 返回。
- `kernel/cua/lib/native-client.js` — 把底层失败文本保留在错误消息中，便于定位原生连接问题；不改变协议、授权或回执判定。
- `kernel/cua-windows/lib/index.js` — 指向内嵌依赖，增加 Windows 助手加载、诊断、并发写通道 `yupingSceneLedger`、`createInputChannel` 与御屏扩展点接线。
- `kernel/cua/assets/computer-use.md` — 改写为御屏通用操控说明。

其余被加载的 vendored 模块和 `kernel/cua-windows/native/` 下的全部原生二进制保持上游字节一致；未改动其线上协议与默认实现。没有使用的上游入口和测试未纳入本目录。
