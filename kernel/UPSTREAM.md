# 内嵌内核来源与改动

`kernel/` 包含 DSH 官方电脑操控包的 MIT 授权源码副本：`@deepseek-ai/dsh-cua`、`@deepseek-ai/dsh-cua-windows`、`@deepseek-ai/dsh-computer-use` 及其随附的 `zod`。内嵌内核基线为 `0.4.0-alpha.1`；宿主回归开发依赖仍固定为 `0.3.0-rc.4`；宿主包回归脚本同时支持在 `0.3.0-rc.4` 与 `0.4.0-alpha.1` 安装包上运行。四份原始 `LICENSE` 与 `kernel/cua/assets/computer-use.md` 一并保留。

## 当前扩展原则

御屏只扩展通用能力：同窗元素操作、窗口读取、OCR/标注、截图、等待、并行填字、多路后台指针和独立弹窗。生产路径不启用自定义场景栅栏，不按微信或其他应用名称、类名、窗口标题或附件类型分流。

官方授权、撤销、系统输入权限、原生输入回执和错误语义保持为基线。御屏增益层只在对应能力被显式启用时工作，不替代官方 `cua` 工具，也不改变其原生协议。外层既有并发协调按 Windows 0.4.0-alpha.1 官方滚轮的实际系统输入归入全局通道，御屏后台 pointer 滚轮保持窗口消息路径；本轮原生文件不变。官方执行助手只使用随包清单核验部署；已移除旧任意自定义 helper 启动路线，旧外部配置覆盖字段忽略而非选择其他执行器，底层官方 factory 所需的已校验路径参数保留。无焦点/独立 COM 和原生补丁路线已关闭。

## 本地文件

与官方 `0.4.0-alpha.1` 包中对应源码逐字节对照，以下 7 个源码/技能文件不同；原生分发物另列于后，不混入此计数。

- `kernel/cua/lib/index.js` — 改为直接导入独立 `native-client.js` 的 `NativeClient` / `NativeError`，不再内嵌传输层副本；保留内嵌模块引用，增加增益层可选的 `beforeDispatch` / `afterDispatch` 扩展点、额外观察授权、紧急停止和本地化输入权限文案；使用轻量 `sceneLedger` 仅做同窗/跨窗并发写通道协调，并移除已退役的旧场景栅栏与表单探针分支；并行填字按精确窗口绑定复用有界、空闲回收的私有原生输入通道（`parkedInputChannels`），撤销、失败或释放时关闭；同一应用按官方授权 identity 分组，首窗跨应用汇合，后续同应用在原应用锁下依次写入，私有 lane current() 仅复核原窗口绑定；会话授权 identity 保留原生 `windows.executablePath` 属性作为 WGC 新鲜帧的进程映像校验输入（仍由原生助手复核，不改变授权决定）；接入 `0.4.0-alpha.1` 的 `normalized` 坐标与 `mouseMove({moveBy:true})` 相对位移协议、`simulateUserInput` 配置，并保留 `relative` 迁移报错；系统输入批准后的隐式 `activate` 改在御屏 `beforeDispatch` 守卫之后执行（只读/急停/高危拒绝不再先把目标切到前台），激活本身经守卫与正常 `submit` 路径派发并计入场景账本和审计，官方 `SYSTEM_INPUT_APPROVED` 与 `POINTER_OUTSIDE_WINDOW` 错误映射不变，预派发或激活失败时主动为已登记的原请求补报 `not-dispatched` 收尾；`mouseMove({moveBy:true})` 的位移量不再作为绝对坐标生成 `visualHint`；跨 `activate` 预激活包装继续携带授权上下文，守卫等待后仍复核代理与选择未失效；cua 工具参数用 PTC 可渲染的 JSON Schema 子集提供类型，原 Zod 解析仍是唯一执行前验证。`invoke` 的未验证回执带 `note` 说明；共享 `ptcRuntime` 也注册 `globalThis.cua = connectCua(() => tools.cua, () => tools.computer_mouse)` 环境初始化器；后一个参数惰性解析当前已公开的 pointer 绑定，独立 cua_run_code 仍仅注册原 cua，并修正 `run_code` 的 raw prompt。
- `kernel/cua/lib/guidance.js` — 对齐 `0.4.0-alpha.1` 原生提示基线（`normalized` 千分比坐标、`mouseMove` 的 `moveBy` 相对位移与系统输入匹配规则、相对选项迁移报错），清理已退役的旧场景字段（`withScene` / `scene.next` / `verifiedAction`）并保持御屏 `click(id)`、`runningOnly`、`waitForTree` 与回执语义一致；说明 `getCapabilities().methods` 是底层操作名、`apiMethods` 才是对象 API 名，并明确 invoke 的 UIA pattern 声明不保证生效、普通按钮优先 click；标注 `app.getWindow` 返回 `Promise<Window>`、所有方法要 await；共享 `run_code` 优先用已初始化的 cua，仅缺失时按实际提示执行双 resolver；方法目录同步 `revealListItem` 的显式 autoDown/autoUp、同窗 pointerId/物理坐标与官方 Windows scroll 的真实系统指针语义；说明动态树等待的采样标记、明确菜单读取与切换目标窗后的独立观察。
- `kernel/cua/lib/bridge.js` — 指向内嵌 `zod`，保留程序桥对象投影、轻量 `effectStatus`/`next` 与 `waitForTree`/`waitForWindows`；对象 API 的鼠标/滚轮坐标选项跟随 `0.4.0-alpha.1` 使用 `normalized` 与 `moveBy`，旧 `relative` 会得到迁移错误；`getCapabilities()` 返回 `apiMethods` 列出对象 API 名（`methods` 仍为底层操作）；JS 窗口方法 `revealListItem` 复用原生读树和滚轮，使用新树的完整性标记、条目标识和裁剪后几何来确认定位稳定；快照过期时只有限补读，不重发滚轮；`src/virtual-list.js` 默认接受 `normalized:true`；对象 API 的 `findApps({query:"..."})` 仅兼容严格单字段非空字符串并归一化为同一原只读调用；不猜 app identity、重试或自动启动，原 native schema 不变。共享 PTC 指定本窗已有 pointerId 时显式 `normalized:false`，用现有 computer_mouse 的授权核验与结构回执发送窗口消息，不能退回系统 scroll。旧 `relative` 和 `moveBy` 在首次读树前拒绝，默认整数步距不变，显式 autoDown/autoUp 才按连续覆盖调步距。普通读树字符串及原生请求接口不变；waitForTree 增加已有采样完整性和差分请求标记，被后读覆盖的采样不匹配，仍由调用者谓词确认结果。显式菜单读取与嵌套滚动视口裁剪在原虚拟列表扩展中实现。 本轮在程序桥内部对自适应露边原生校正约束当前观察及目标身份，严格绑定原 `listActions` 广告的 ScrollItem.ScrollIntoView 和原 `performAction`；校正前后仍复用现有授权/观察机制，无新增顶级工具或其他滚动通道。见[验收](../docs/1.0.0/selection-edge-20261224/README.md)。当前 `revealListItem` 的选择观察投影只复用同一稳定详细树中明确布尔值和模式公告，缺失字段不改变旧返回形；不增加原生调用和自动写，真正选择仍由原官方接口与回读完成。Windows 支持在同一稳定观察提供合格 `screenPoint` 坐标候选，复用原对象桥当前观察凭据，非 Windows 不返回该候选。速度续轮仍由同一 `waitForObservation` 实现轮询，仅对已中心匹配的列表项以剩余原 220 ms 稳定期/总预算约束下一次休眠；普通等待、最终独立观察与原生派发不变。
- `kernel/cua/lib/ptc-schema.js` — 把 Zod 的 JSON Schema 投影为 PTC SDK 类型渲染器支持的子集（去 `$schema`/`$defs`/`$ref`/约束关键词，`anyOf`/type array 转 `oneOf`）；仅用于模型类型文本，执行前校验仍用原 Zod schema。
- `kernel/cua/lib/native-client.js` — 作为主 CUA、窗口活动读取与并行输入共用的单一 `NativeClient` / `NativeError` 实现；保留主路径的 `wire` / `assertDispatch` 回执钩子，并把底层失败文本保留在错误消息中，便于定位原生连接问题；不改变协议、授权或回执判定。
- `kernel/cua-windows/lib/index.js` — 指向内嵌依赖，增加 Windows 助手加载、诊断、并发写通道 `yupingSceneLedger`、`createInputChannel` 与御屏扩展点接线；同步官方 `0.4.0-alpha.1` 的 `simulateUserInput` 透传（`src/index.js` 对齐官方普通布尔启动测试配置，默认关闭且不加前端开关；仅传给御屏接管的 provider，不写官方开关）与 `moveBy` 相对位移/DPI/系统输入说明；invoke 的方法说明补充“宣称支持 InvokePattern 不代表生效”。
- `kernel/cua/assets/computer-use.md` — 改写为御屏通用操控说明（压缩重复对象 API 指引，明确共享自动初始化/双 resolver 与独立入口边界、官方 Windows scroll 系统指针、现有后台指针路线、同应用顺序填字及新帧候选边界），保留御屏标题与增益/并行/能力分组板块；坐标说明对齐 0.4 的 `normalized`（读树或截图后可用）与 `moveBy`（不搭配 `normalized`/元素 ID），并明确 `details:true` UIA bounds 为全局物理坐标、非归一化坐标点击取同窗最新截图像素（不是全局坐标）、归一化值 0–999；并同步按住鼠标键时各次移动保持同一 `useSystemInput`（不一致返回 `INPUT_BUSY`）的规则。新增动态树完整性、菜单/裁剪视口、OCR词框仍为候选、owner关联不保证可点及切窗重读指引，不改变工具注册。

其余随附的 JS 模块与桌面版对应文件字节一致。未使用的上游入口和测试未纳入本目录。

## 既有显式指针增益

`worker/bin/pointerhost.cs` / `pointerhost.exe` 属于原有显式虚拟指针能力，不是 DSH 官方签名原生执行内核。这次仅在现有 `computer_mouse` 单击及其 inspect/队列中支持明确 `screenPoint`，核对 DWM/原始物理矩形后用一次 raw 原点减法，并复用原 HitChild/客户区/消息派发；不新增原生进程、系统鼠标、权限链或另一套 click。执行前重复核实同一矩形和原目标不是重复执行。已有 x/y、拖动、滚轮语义保持。

沿用 `worker/bin/build-pointerhost.ps1` 重新编译（94,208 B；本轮新增空闲停留期 15 ms / 80 ms 动态定时器与帧循环列表复用，PE 元数据非确定，文件 SHA 随构建变化）。当前源码 SHA-256 `67f4b952bf35ccada07c4bca8e3d128131733886a0187d68e4bf870745d89b05`，实际输出 EXE `2818017819e5ab66609ee5d99d8100ea71b6239abfb95903b990088ed0e13e43`。不修改原厂输入 helper 或视觉助手。

## 私有视觉助手（不属于内嵌输入内核）

当前私有视觉清单修订 0.4.0-alpha.1-yuping.6：沿用 .3 的正常 completed 末窗有界退休壳、returnRevision 与 hide-return 首物质帧交接协议，在 .4 的底壳 IndSmoke 材质与 .5 的像素锁定交叉淡融之上，修复 `WindowHint.cs` 底部状态胶囊图标与暂停双条的光学左右对称（`iconSlot` 16.5 DIP 左对齐、`row.Margin` 15 DIP、暂停双条左缘齐平 0.25 DIP），通过 91/91 `SilkFixture` 离屏校验；所有 18 个依赖 DLL、锁定文件与原上游输入/安装保持不变。实际操控视觉持有者按原完成事件退场，其授权状态与真实输入不因视觉交接改变；旧或失效 token 不播，原上游安装与输入内核不变；SDK、依赖锁与已修复的 11.0.1 依赖保持原值。

用户批准在原厂 MIT `@deepseek-ai/dsh-cua-animations` 0.4.0-alpha.1 Windows x64 源码基础上，单独构建视觉派生物，仅调整窗口状态牌材质/外观和逐窗 Presence/寿命的视觉返回协议。完整源码、原厂许可、差异、锁定依赖与构建指引见 [worker/silk-animator-source](../worker/silk-animator-source/BUILD.md)；运行时与清单位于 `worker/bin/silk-animator/win32-x64/`，与原厂入口相互独立。`src/pointers/silk-runtime.js` 验证整树完整性并使用相同内容地址原子暂存，失败沿用官方视觉助手，绝不混用两种协议或另起官方指针。原厂安装包、上述 7 个内嵌内核差异及官方操控 EXE/DLL 未改。

1.0.0 当前候选沿用前一研发阶段已修补的私有视觉派生助手锁定依赖：System.Text.Json 11.0.0 → 11.0.1，及其实际最低依赖要求的 Microsoft.Bcl.AsyncInterfaces、System.IO.Pipelines、System.Text.Encodings.Web 同步11.0.1；其余18个锁定包保持。原官方输入及官方视觉回退依然遵循原上游安装，不擅自替换。实际构建、依赖锁与验证见 [BUILD.md](../worker/silk-animator-source/BUILD.md)。

Windows 原生助手单独对照：本目录内的 26 个运行载荷（25 个 EXE/DLL，含 `zh-Hans` 资源程序集；另有 1 个 exe.config）均与随附 `cua-helper.json`（`0.4.0-alpha.1`，提交 `30555dc`）中的 SHA-256 一致；原生 helper 可执行文件 SHA-256 为 `1e93c1433cf047d35d6a9e1a6652e670dbe9f089e4e0e3ffe661b58630a9c9c9`。桌面安装包是另一份同版本分发物，没有这份独立清单；不应声称两个制品逐字节相同。2026-12-25 当前样本：官方桌面 ASAR 对应 EXE SHA-256 `028a1e8ebf58cb1667a11227fde566efa670d6799ac97b71f91a7cdad6ec7d5e`，与随包版本同为 816624 B 且有效 DeepSeek 签名；实际差异只在 PE checksum/security directory/证书表（5755 字节），归零上述封装区域后均为 `829e566794bdc2a3cc1a005a966af333ef880cf2e3c356e449ff856c898025cd`。这是同版原生代码内容证据，不是新控件实机行为证明；两文件及原清单均未改变。
