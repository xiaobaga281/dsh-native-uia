# 内嵌内核来源与改动

御屏的公开 `getApp` 成功后，宿主把已选择的应用身份交给现有只读增益钩子，用于查询本地有效笔记与配方数量。程序桥只新增可选 `app.memoryHint`；不转发身份对象或路径。原生返回值仍经过原协议过滤，未授权的发现结果、失败选择和私有输入通道均不提供此提示。正文仍经显式记忆工具检索。

2026-12-27 续轮仅调整程序桥和御屏增益。桥接层按当前工具绑定合并同步相邻、参数相同的普通完整树调用，任何等待、差分、后续步骤都重新读取。慢读计入轮询间隔，保留列表稳定性验证。技能补充列表选择、数字框及表单回读复用。官方助手、原生协议、权限和回执流程保持原样。

2026-12-30 增益层与自研助手强化：仅修改插件增益层（`package.json`、`src/`、`client/`、`worker/bin/` 四个自研 C# 助手源码及重编译产物）与本文件/`computer-use.md` 技能说明；`kernel/cua/lib/*`、`kernel/cua-windows/*`、`kernel/computer-use/*`、`kernel/zod/*` 及随包官方 `kernel/cua-windows/native/bin/win-x64/*` 全部 30 个文件（`cua-helper.json`）与 `worker/screen-capture.ps1` 保持原样未动。官方内核侧已核实的既有边界（如 `scene.startWrite` 排序、`connectCua` 读排队与官方 `cua-windows` 回退）继续保留，未做任何改写。

`kernel/` 包含 DSH 官方电脑操控包的 MIT 授权源码副本，涉及 `@deepseek-ai/dsh-cua`、`@deepseek-ai/dsh-cua-windows`、`@deepseek-ai/dsh-computer-use` 及随附的 `zod`。当前开发基线为 `0.4.0-rc.2`。宿主开发依赖同步该版本。四份原始 `LICENSE` 与 `kernel/cua/assets/computer-use.md` 一并保留。

对照官方 npm 的 `@deepseek-ai/dsh-cua` 和 `@deepseek-ai/dsh-cua-windows`，0.4.0-rc.1 到 0.4.0-rc.2 的 lib 目录及官方技能正文无变化。御屏保留本地扩展，并在技能中区分对象目录、作用域和动态绑定。Windows x64 制品来自 [官方 Windows 包](https://www.npmjs.com/package/@deepseek-ai/dsh-cua-windows/v/0.4.0-rc.2)。

## 当前扩展原则

程序桥 `cua.waitForApps` 复用 `listApps` 和已有的有界只读等待；不切换应用。每次 `getApp` 创建独立窗口观察表，`win.target` 只投影当前选择的只读参数对，不证明授权。`window.sequence` 仅在程序内组合原有操作，用同一窗口当前完整树判断准备状态和目标状态；写入只由调用者的原窗口方法执行，保留原始回执。每步默认等待 2 秒（0–10000 ms），只轮询读取。上述增益不更改 native schema。
1.0.1 分发校验固定官方原生目录、私有动画运行目录和有源码摘要的 native 目录的原始字节，防止 Git 更换换行符。场景账本修订 3 让同应用普通指针共享应用通道，焦点输入独占该通道。虚拟指针助手在渲染后重新命中，标准按钮激活前再次确认，缺员或入组失败不会转成单发。每个窗口按自己的保持时长释放。

御屏只扩展通用能力：同窗元素操作、窗口读取、OCR/标注、截图、等待、并行填字、多路后台指针和独立弹窗。生产路径不启用自定义场景栅栏，不按微信或其他应用名称、类名、窗口标题或附件类型分流。

官方授权、撤销、系统输入权限、原生输入回执和错误语义保持为基线。御屏增益层只在对应能力被显式启用时工作，不替代官方 `cua` 工具，也不改变其原生协议。外层既有并发协调按 Windows 官方滚轮的实际系统输入归入全局通道，御屏后台 pointer 滚轮保持窗口消息路径；本轮原生文件不变。官方执行助手只使用随包清单核验部署；已移除旧任意自定义 helper 启动路线，旧外部配置覆盖字段忽略而非选择其他执行器，底层官方 factory 所需的已校验路径参数保留。无焦点/独立 COM 和原生补丁路线已关闭。

## 官方技能对照

升级时对照宿主包 `@deepseek-ai/dsh-cua/assets/computer-use.md` 的三部分，同时核对同包 `lib/guidance.js` 和 `@deepseek-ai/dsh-cua-windows` 的平台提示。手册按使用阶段组织，官方规则分布如下。

| 官方主题 | 御屏手册 | 保留的差异 |
| --- | --- | --- |
| 尽量不干扰用户 | 第 1、2 节的入口、窗口交接、前台、系统输入与无人值守规则，第 3 节的操作选择 | 普通按钮优先按当前元素点击，避免将 UIA 接受 invoke 当作已生效。Windows 官方滚轮走系统指针，后台虚拟滚轮另走窗口消息。 |
| 步骤失败 | 第 2 节的停止和撤权，第 3 节的状态、错误与恢复表 | 结合逐窗快照与派发回执区分未派发、结果不明和已验证，避免重复写入。 |
| 询问、确认、隐私与报告 | 第 2 节的文件保护、授权、留痕与收尾，第 4 节的截图范围 | 增益层可显式采集桌面合成画面，区域 OCR 过滤不能限制原始采集范围。 |

默认由宿主按需组合 API 和手册。兼容性测试检查注册内容和宿主渲染结果是否完整，规则含义仍需逐项审查。

2026-12-26 复核：手册保留全部规则并按“去重、不删边界”压缩到约 28.8k 字符，连同内嵌 API 参考一起低于 DSH `spill-policy` 默认 12,500 token 内联上限（`scripts/cua-runtime-decision.test.mjs` 有保守预算断言），避免宿主转存时挖掉授权/交接中段。实测补充：Windows 原生 UIA `getAccessibilityTree`/`invoke`/`setValue` 在部分 WinForms 窗口上会把目标带到前台；窗口消息 `click(elementId)` 与 `computer_mouse` 是稳定的后台路径。`sceneLedger` 对普通窗口写入只锁物理 HWND，因此同进程不同窗口的虚拟鼠标并行不再被应用槽位误拦；系统输入、键盘焦点与同一 HWND 仍串行。

## 本地文件

与官方 `0.4.0-rc.2` 包中对应源码逐字节对照，以下 8 个源码/技能文件不同。原生分发物另列于后。

独立程序的 `PtcToolRegistry.include()` 只引用宿主当前可见的御屏查找、等待、文字解析三个只读原定义（`computer_find`、`computer_wait`、`computer_parse`），不复制执行器。需直接返回标注/桌面图像的工具与写入工具仍留在程序外，因为官方 PTC 仅把 `cua` 的图像直接交给程序内部。官方 `cuaPrograms.registerExtension()` 面向静态工具和初始化代码；逐会话增删会触发整个独立程序栈重建，因此未用于按需加载。共享 PTC 保持原有接线。

其中 CUA 派发接线依据提供者持有的私有输入通道标记内部读写。增益层据此省略仅面向模型的 OCR 补充、公开快照缓存、记忆提示与写后预取。私有通道的纯只读 `getState` 使用 `access.readCached`（保留在途操作跟踪、读写前后权限复查与撤权取消，但不进入按应用加锁的写入队列），使同一应用多个已授权窗口的读树能在各自独立管道上并行完成；写入 `setValue` 仍走 `access.run` 与应用锁。该标记不进入工具参数或原生协议。

桥接回执账本（`createNativeMutationReceipt`）仅在原生拒绝帧与请求和最终异常码匹配、属于明确的派发前拒绝且没有自动放行或显式派发证据时，保留拒绝码并标记 `not-dispatched`。不能将可能部分完成的 `INPUT_BLOCKED`、已放行后的错误或取消后迟到的拒绝帧当作未派发证明。无法判定时仍报 `NATIVE_OUTCOME_UNKNOWN`，不重发。`waitForObservation` 分开报告谓词类型和 `timeoutMs`（0..10000 ms）范围错误。程序桥的能力查询失败只清除自身缓存，不恢复另一次失败的查询；返回的能力列表独立于内部快照。

- `kernel/cua/lib/index.js` — 改为直接导入独立 `native-client.js` 的 `NativeClient` / `NativeError`，不再内嵌传输层副本；保留内嵌模块引用，增加增益层可选的 `beforeDispatch` / `afterDispatch` 扩展点、额外观察授权、紧急停止和本地化输入权限文案；沿用自 `0.4.0-alpha.2` 的改动：移除已从 `@deepseek-ai/dsh-ptc-runtime-node@0.4.0-alpha.2` 删除的 `configuration` 子路径导入，`CuaAccess.ptcConfiguration()` / `enablePersistentPtc()` 对齐 `RemoteError` 语义，`CuaConfigFields` 新增 `progressiveDisclosure` 并移除 `executionMode`/`scriptPersistence` `Schema.never()` 占位，`installCuaTools` 同步 `registerComputerUseProvider` / `mountCuaSkill`（统一用 `getRegistration()`，按需模式直接用 `skills.registerProvider`，保留 `armSharedPtcCuaInitializer` 与双 resolver `rawText()`）及可重载的 `cuaPrograms.registerExtension`（保留 `bindInputProgram` 与 `usableScreenshotTarget`，按 rc.2 直接使用 `standaloneRunCode.runtime`，不再注入已停用的运行参数）；使用轻量 `sceneLedger` 仅做同窗/跨窗并发写通道协调，并移除已退役的旧场景栅栏与表单探针分支；并行填字按精确窗口绑定复用有界、空闲回收的私有原生输入通道（`parkedInputChannels`），撤销、失败或释放时关闭；同一应用按官方授权 identity 分组，首窗跨应用汇合，后续同应用在原应用锁下依次写入，私有 lane current() 仅复核原窗口绑定；会话授权 identity 保留原生 `windows.executablePath` 属性作为 WGC 新鲜帧的进程映像校验输入（仍由原生助手复核，不改变授权决定）；接入 `0.4.0-alpha.1` 的 `normalized` 坐标与 `mouseMove({moveBy:true})` 相对位移协议、`simulateUserInput` 配置，并保留 `relative` 迁移报错；系统输入批准后的隐式 `activate` 改在御屏 `beforeDispatch` 守卫之后执行（只读/急停/高危拒绝不再先把目标切到前台），激活本身经守卫与正常 `submit` 路径派发并计入场景账本和审计，官方 `SYSTEM_INPUT_APPROVED` 与 `POINTER_OUTSIDE_WINDOW` 错误映射不变，预派发或激活失败时主动为已登记的原请求补报 `not-dispatched` 收尾；`mouseMove({moveBy:true})` 的位移量不再作为绝对坐标生成 `visualHint`；跨 `activate` 预激活包装继续携带授权上下文，守卫等待后仍复核代理与选择未失效；cua 工具参数用 PTC 可渲染的 JSON Schema 子集提供类型，原 Zod 解析仍是唯一执行前验证。`invoke` 的未验证回执带 `note` 说明；共享 `ptcRuntime` 也注册 `globalThis.cua = connectCua(() => tools.cua, () => tools.computer_mouse)` 环境初始化器；后一个参数惰性解析当前已公开的 pointer 绑定，独立 cua_run_code 的对象桥仍不接入指针，并修正 `run_code` 的 raw prompt。本轮精简宿主热路径：`CuaPermissionStore` 增加锁外只读 `withReadState`，真实 JSON 后端按文件 `ino/size/mtimeNs/ctimeNs` 指纹复用已验证快照，非 JSON 后端、首次迁移及不稳定读取回到原加锁事务，快读校验单元名、版本、表结构和权限状态；写事务仍持 `cua-permissions` 跨进程锁并原子提交，`requireAccess` / `authorizeWindowRead` / `status` 等纯读改走该路径，外部进程原子撤销在下一次检查立即生效；同进程持久化 `withState` 与 `withApplication` 增加 Promise 队列，避免同进程抢文件锁触发 20/40/80 ms 退避，跨进程文件锁语义不变；`realpath`、权限 domain spec 缓存一次。`backend.afterDispatch` 移出 `access.run` 应用派发租约，稀疏树 OCR 不再占着应用锁，`getState` 在交付结果前复核授权；`CuaCoordinates.parameters` 在权威 Zod 校验后只做浅拷贝，避免每步重复深校验/深拷贝。
- `kernel/cua/lib/native-build.js` — 指向内嵌 `zod` 与单一 `native-client.js`，沿用自 `0.4.0-alpha.2` 的 `sourceNativeHelper`。
- `kernel/cua/lib/guidance.js` — 对齐 `0.4.0-alpha.1` 原生提示基线（`normalized` 千分比坐标、`mouseMove` 的 `moveBy` 相对位移与系统输入匹配规则、相对选项迁移报错），清理已退役的旧场景字段（`withScene` / `scene.next` / `verifiedAction`）并保持御屏 `click(id)`、`runningOnly`、`waitForTree` 与回执语义一致；说明 `getCapabilities().methods` 是底层操作名、`apiMethods` 才是对象 API 名，统一 invoke 回执与方法指导，画面暂未变化不能证明可重复派发，普通按钮优先 click；标注 `app.getWindow` 返回 `Promise<Window>`、所有方法要 await；共享 `run_code` 优先用已初始化的 cua，仅缺失时按实际提示执行双 resolver；方法目录同步 `revealListItem` 的显式 autoDown/autoUp、同窗 pointerId/物理坐标与官方 Windows scroll 的真实系统指针语义；说明动态树等待的采样标记、明确菜单读取与切换目标窗后的独立观察。
- `kernel/cua/lib/bridge.js` — 指向内嵌 `zod`，保留程序桥对象投影、轻量 `effectStatus`/`next` 与 `waitForTree`/`waitForWindows`；对象 API 的鼠标/滚轮坐标选项跟随 `0.4.0-alpha.1` 使用 `normalized` 与 `moveBy`，旧 `relative` 会得到迁移错误；`getCapabilities()` 返回 `apiMethods` 列出对象 API 名（`methods` 仍为底层操作）；JS 窗口方法 `revealListItem` 复用原生读树和滚轮，使用新树的完整性标记、条目标识和裁剪后几何来确认定位稳定；快照过期时只有限补读，不重发滚轮；`src/virtual-list.js` 默认接受 `normalized:true`；对象 API 的 `findApps({query:"..."})` 仅兼容严格单字段非空字符串并归一化为同一原只读调用；不猜 app identity、重试或自动启动，原 native schema 不变。共享 PTC 指定本窗已有 pointerId 时显式 `normalized:false`，用现有 computer_mouse 的授权核验与结构回执发送窗口消息，不能退回系统 scroll。旧 `relative` 和 `moveBy` 在首次读树前拒绝，默认整数步距不变，显式 autoDown/autoUp 才按连续覆盖调步距。普通读树字符串及原生请求接口不变；waitForTree 增加已有采样完整性和差分请求标记，被后读覆盖的采样不匹配，仍由调用者谓词确认结果。显式菜单读取与嵌套滚动视口裁剪在原虚拟列表扩展中实现。 本轮在程序桥内部对自适应露边原生校正约束当前观察及目标身份，严格绑定原 `listActions` 广告的 ScrollItem.ScrollIntoView 和原 `performAction`；校正前后仍复用现有授权/观察机制，无新增顶级工具或其他滚动通道。见[验收](../docs/1.0.0/selection-edge-20261224/README.md)。当前 `revealListItem` 的选择观察投影只复用同一稳定详细树中明确布尔值和模式公告，缺失字段不改变旧返回形；不增加原生调用和自动写，真正选择仍由原官方接口与回读完成。Windows 支持在同一稳定观察提供合格 `screenPoint` 坐标候选，复用原对象桥当前观察凭据，非 Windows 不返回该候选。速度续轮仍由同一 `waitForObservation` 实现轮询，仅对已中心匹配的列表项以剩余原 220 ms 稳定期/总预算约束下一次休眠；普通等待、最终独立观察与原生派发不变。本轮 `getApp` 在同一桥接内复用一次 provider 能力查询（对象 API 仅使用固定的 `systemInput` / `keyboard` / `appLevelAccessibility` 标志），显式 `api.getCapabilities()` 仍实时查询原生；失败后缓存自动失效可重试。
- `kernel/cua/lib/ptc-schema.js` — 把 Zod 的 JSON Schema 投影为 PTC SDK 类型渲染器支持的子集（去 `$schema`/`$defs`/`$ref`/约束关键词，`anyOf`/type array 转 `oneOf`）；仅用于模型类型文本，执行前校验仍用原 Zod schema。
- `kernel/cua/lib/native-client.js` — 作为主 CUA、窗口活动读取与并行输入共用的单一 `NativeClient` / `NativeError` 实现；保留主路径的 `wire` / `assertDispatch` 回执钩子，并把底层失败文本保留在错误消息中，便于定位原生连接问题；不改变协议、授权或回执判定。
- `kernel/cua-windows/lib/index.js` — 指向内嵌依赖，增加 Windows 助手加载、诊断、并发写通道 `yupingSceneLedger`、`createInputChannel` 与御屏扩展点接线；沿用自官方 `0.4.0-alpha.2` 的 `appCastExecutablePath` / `resolveNativeExecutable`、`## Platform rules` 章节位置调整，并在原生 Windows x64/arm64 通过 `ctx.provide('cuaAppCastHelperPath', ...)` 优先提供已校验 ASCII 暂存的同目录 `dsh-app-cast-helper.exe`（缺失时回退随包副本）；保留 `0.4.0-alpha.1` 的 `simulateUserInput` 透传（`src/index.js` 对齐官方普通布尔启动测试配置，默认关闭且不加前端开关；仅传给御屏接管的 provider，不写官方开关）与 `moveBy` 相对位移/DPI/系统输入说明；中文路径回退递归复制本地化资源并在提供者释放时清理临时目录。插件启动配置透传 progressiveDisclosure，默认按需加载。Windows 选择器说明跟随 CuaAppInfo 标题，invoke 复用共享方法说明。
- `kernel/cua/assets/computer-use.md` — 基于当前插件真实 Windows 能力与官方 `0.4.0-rc.2` 安全/共处基线重写的英文技能手册（补回被 `0.10.8` 裁掉的打扰等级、与用户共处/焦点抢回、高危确认四档边界、防提示词注入、隐私留痕与错误恢复映射，并按真实 `src/guard.js` 与各增益工具代码整理五套坐标系对照表、`computer_use_capability` 分组/租期、`computer_find`/`wait`/`parse`/`annotate`/`screen`/`popup`/`revealListItem`/`computer_mouse`（含 `create`、`parallel`、`parallelInput`）/`computer_note`/`computer_recipe` 完整契约）；按任务入口、用户协作、目标与结果验证、按需增益组织。示例覆盖窗口绑定、表单复核、弹窗等待与并行输入。保留工具注册与固定提示预算。

悬停指引对应御屏 `computer_mouse` 的 `move` 选项 `hoverMs`。原指针助手在有界停留后投递 `WM_MOUSEHOVER`，实际弹窗使用原观察工具核对。官方 CUA 入口维持原生 `mouseMove` 合同。

其余随附的 JS 模块与桌面版对应文件字节一致。未使用的上游入口和测试未纳入本目录。

## 既有显式指针增益

`worker/bin/pointerhost.cs` / `pointerhost.exe` 属于原有显式虚拟指针能力，不是 DSH 官方签名原生执行内核。在现有 `computer_mouse` 单击及其 inspect/队列中支持明确 `screenPoint`，核对 DWM/原始物理矩形后用一次 raw 原点减法，并复用原 HitChild/客户区/消息派发；不新增原生进程、系统鼠标、权限链或另一套 click。执行前重复核实同一矩形和原目标不是重复执行。已有 x/y、拖动、滚轮语义保持。`hello.parallelBatch` 能力允许普通 `click`/`move`（无 `screenPoint`、`hoverMs`、修饰键、双击或自定义敏感词）的并行组携带同一 `cohortId`/`cohortSize`；助手先对组内全部窗口身份、可见性、标题、边界和目标子窗口做预检，任一失败整组零消息派发；全部通过后所有指针在同一 WPF 渲染帧显示按压，再由单线程按紧循环逐窗返回独立回执，取消/关闭时释放保持态。对命中标准 `Button`/WinForms `.BUTTON.` 的无修饰单次左击，使用 `WM_MOUSEMOVE`、`BM_SETSTATE`、`holdMs` 后 `BM_CLICK`：WinForms 不会因后台 posted down/up 可靠触发 `Click`，而控制消息能在不抢前景的情况下产生真实业务事件；清理路径清除保持态但不触发 Click。右键、中键、双击、修饰键和非标准目标仍走原消息路径。旧助手无 `parallelBatch` 时 Hub 自动回退原逐路请求，单项与其余手势路径不变。`worker/bin/popup.cs` / `popup.exe` 对同一类标准按钮单次左击同样使用 `BM_CLICK`。

运行 `node scripts/artifact-report.mjs` 动态读取 pointerhost 与 popup 的源码、EXE 大小及 SHA-256。构建分别使用 `worker/bin/build-pointerhost.ps1`、`worker/bin/build-popup.ps1`。指针启用 BitmapCache，动画与窗口跟踪各自切换活动和空闲间隔，保留 hoverDwell 与 parallelBatch。

## 私有视觉助手（不属于内嵌输入内核）

[私有视觉清单](../worker/bin/silk-animator/win32-x64/yuping-silk-animator.json) 记录独立版本与 SHA-256。验收脚本比对最新构建记录、实际 EXE 和 SilkFixture 结果。保留光学对称与末窗交接，薄云采用 GPU 变换，目标节拍 60 fps。

用户批准在原厂 MIT `@deepseek-ai/dsh-cua-animations` 0.4.0-alpha.1 Windows x64 源码基础上，单独构建视觉派生物，仅调整窗口状态牌材质/外观和逐窗 Presence/寿命的视觉返回协议。完整源码、原厂许可、差异、锁定依赖与构建指引见 [worker/silk-animator-source](../worker/silk-animator-source/BUILD.md)；运行时与清单位于 `worker/bin/silk-animator/win32-x64/`，与原厂入口相互独立。`src/pointers/silk-runtime.js` 验证整树完整性并使用相同内容地址原子暂存，失败沿用官方视觉助手，绝不混用两种协议或另起官方指针。原厂安装包、上述内嵌内核差异及官方操控 EXE/DLL 未改。

1.0.0 当前候选沿用前一研发阶段已修补的私有视觉派生助手锁定依赖：System.Text.Json 11.0.0 → 11.0.1，及其实际最低依赖要求的 Microsoft.Bcl.AsyncInterfaces、System.IO.Pipelines、System.Text.Encodings.Web 同步11.0.1；其余18个锁定包保持。原官方输入及官方视觉回退依然遵循原上游安装，不擅自替换。实际构建、依赖锁与验证见 [BUILD.md](../worker/silk-animator-source/BUILD.md)。

Windows x64 目录保留官方运行载荷、投屏助手及许可、简体中文资源与 `cua-helper.json`，共 30 个文件。官方清单版本为 `0.4.0-rc.2`，原生构建提交为 `327753d5`。两份 EXE 的 DeepSeek Authenticode 签名已核实。逐文件 SHA-256 见[随包校验清单](../src/cua-helper-win-x64.json)。运行 `node scripts/cua-helper-manifest.mjs --check` 复核。桌面安装程序中的独立签名制品与 npm 包的文件摘要可能不同。
