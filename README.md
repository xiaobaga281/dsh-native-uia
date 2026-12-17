# 御屏 · dsh-native-uia

给 DeepSeek Harness（DSH）桌面端提供 **Windows 电脑操控纯增益插件**（当前版本 **0.10.7**），零重复实现、职责边界清晰：

> ⚠️ **与官方操控插件二择一（互斥）**：御屏已内嵌同一份官方 MIT `dsh-cua-windows` 内核，**请勿再同时启用官方 `@deepseek-ai/dsh-cua`（ui-cua）插件**。两者同时启用会重复注册 `computerUse` 操控服务与内核实例，导致插件启用失败或操控行为不确定。单装御屏即可获得官方全部能力与本插件全部增强；若你已在用官方 CUA，请先停用它再启用御屏。

![御屏 · dsh-native-uia — Windows 电脑操控纯增益插件](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.7/promo/00-hero.png)

### 宣传图：四条边界、视觉补位、守卫与指示层

五张均为 1600×900 横版。胶囊不是示意图：`promo/src/pill.css` 与 `client/client.js` 的 1:1 预览、`worker/indicator-server.ps1` 的当前胶囊同一套设计
（172 × 44 DIP、圆角 22、1 DIP 渐变发丝边、18 DIP 鲸鱼槽内 17 DIP 内缩白鲸、13px 字级、底部三层 IndSmoke 薄云 `mist-far`/`mist-near`/`mist-nearb` + 164×6.2 DIP 底沿焦散光斑 + 水平羽化遮罩），
用 `--u` 等比放大，所以放大后仍是同一个胶囊。

| 四条边界 · 封面 | 控件树读不到就用像素补上 |
|---|---|
| 内核零偏离、不做第二套、稀疏必补位、高危先确认。 | 稀疏 UIA 树自动唤醒 `wgc.exe` + `ocr.exe`，六个动作覆盖读/找/等/全屏/弹窗/图。 |
| ![封面](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.7/promo/01-cover.png) | ![视觉增强](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.7/promo/02-vision.png) |

| 危险先停下来，经验留得下来 | 状态一直在，不必回头看 |
|---|---|
| `beforeDispatch` 高危确认卡支持自定义意见原文回传，经验沉淀为跨会话笔记与 `{{param}}` 配方。 | 顶部胶囊各相位有独立措辞与配色，六项外观开关各自独立，`Esc` 40ms 急停。 |
| ![守卫与记忆](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.7/promo/03-guard-memory.png) | ![指示层与控制](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.7/promo/04-indicator.png) |

`promo/` 只保留 5 张发布用 PNG、7 个被源稿引用的素材（`promo/assets/`）、`promo/src/` 源稿与零依赖渲染脚本 `promo/render_posters.mjs`（运行 `node promo/render_posters.mjs` 即可重新出图）；`promo/out-compare/` 是本地对比图生成目录，不随 npm 包发布。

## 更新日志

### v0.10.7 · 速度：OCR 提速、校验缓存复用、激活预热与稳健性修复
- **OCR 提速（默认）**：WinRT OCR 的放大目标长边由引擎上限（`OcrEngine.MaxImageDimension`，远高于实际需要）改为 **2048**（`DSH_NATIVE_UIA_OCR_MAX_EDGE=0` 可回退旧 2×）。真实窗口实测 1440 抓图 OCR 337→213 ms（−36.8%）、1600 抓图 360→214 ms（−40.6%）；已知英文标签相似度持平或略升（0.9071→0.9071 / 0.9124），中文 0.9688 不降，行数不变。坐标换算 `effScale=dw/sw` 不变。
- **像素校验缓存复用**：短 TTL 过期后不再直接整帧重识别。`VisionDaemon.captureAndOcr({ revalidate:true })` 把上次帧的原生像素哈希作为 `expectedHash` 交给 WGC 助手比较：一致即复用缓存 OCR（`cached:true, validated:true`，约 3–27 ms）；画面变化则同一次抓取直接送 OCR，无额外往返。`computer_parse`、`computer_find`（默认）、稀疏 UIA 自动 OCR 已接入；`computer_find(fresh:true)` 仍强制全量重认。实测二次 parse 307→3 ms（−99%）、TTL 过期后 find 292→27 ms（−91%）。
- **单飞合并／超时预算修复**：并发相同请求的合并（`#joinFlight`）自 0.10.5 起已存在，不属于本轮新增；本轮修复为：single-flight 键加入 `captureTimeoutMs`/`ocrTimeoutMs`，不同超时预算的调用不再共享同一个 flight（原先先到者的超时会把预算更大的等待者也提前打断），`revalidate` 使用独立键；`dispose()` 后 `captureWindow`/`captureAndOcr` 直接返回 disposed，不再重启助手。
- **激活预热**：`VisionDaemon.prewarm()` 在插件激活时后台拉起 WGC/OCR 常驻助手，首次 OCR 不再付助手冷启动与引擎加载（722→601 ms，−16.8%）。`LineDaemon` 在就绪行后也挂上空闲计时器：从未被使用的预热助手会在 idle 超时（默认 5 分钟）后自动回收（此前只有收到业务回包才会启动计时，prewarm 的进程会一直驻留）。
- **原生无损提速**：`wgc.exe` 默认 GDI+ 路径改为零拷贝（直接读 SoftwareBitmap 平面锁定），PNG 字节与旧版完全一致、文本/坐标/像素差异为 0，热抓取约快 2–3 ms；旧拷贝路径保留为回退（`DSH_NATIVE_UIA_WGC_FAST=0`）。`ocr.exe` 保留单 worker（`LineDaemon` 为串行 FIFO），结构整理后对同一 PNG 的文本/词/bbox 与旧版完全一致，`ready` 行不变。
- **升级热替换修复**：旧助手进程仍占用 exe 时（Windows 锁定可执行文件），`resolveRuntimeExe()` 不再复制失败后退回仓库路径（可能带 Low Mandatory Level 标签而被 UIPI 拒绝），改为写出版本化副本（`<stem>.<size>-<mtime>.exe`）并启动它；清理只匹配版本化文件名，不会误删 `<stem>.exe`，成功回填正式文件名后也清掉旧版本化副本。
- **测试**：新增 `scripts/vision-daemon.test.mjs`（18 项：缓存 age/ttl、校验复用、超时预算键、dispose/失败清理、prewarm 空闲回收、版本化副本清理等）；新增 `benchmark/reuse-0107.mjs`、`benchmark/ocr-target-edge.mjs` 实测脚本；`scripts/hygiene-check.mjs` 6 项卫生检查。`npm run check` 40 项、guard、lease 及全部专项测试通过。
- **卫生**：改写 24 条历史叙述型注释为当前职责描述（13 个文件，纯注释）；合并 `pruneCaptures`/`pruneScreenCaptures`/`prunePopupCaptures` 三份重复为一份私有实现；移除 `unwrapHostService` 无外部引用的导出；README 修正过时路径与时长，补齐 `esc-watchdog.js` 等目录项。
- **对比图**：`promo/out-compare/compare-bench.png`（延迟 8 项）与 `compare-extra.png`（校验复用/预热 3 个场景；单飞合并自 0.10.5 起已存在，不列为 0.10.7 改进）由 `scripts/bench-compare.mjs` 从真实 JSON 生成；数据见 `benchmark/results/compare-summary.json` 与同目录的 `baseline-0106*.json`、`after-0107.json`、`after-extra.json`。WGC 热抓取 1200 的 +3.3% 在基线复测抖动（中位 3.31% / 最大 5.74%）内，属噪声。
- **宣传图重渲染（v0.10.7 · 当前胶囊设计）**：删除旧 0.10.6 图后按 v0.10.7 源稿重渲染 5 张 1600×900 宣传图。胶囊由旧烘焙稿换成与当前实现同一套设计：`promo/src/pill.css` 镜像 `client/client.js` 的 1:1 预览与 `worker/indicator-server.ps1`（172×44、1 DIP 渐变发丝边、内腔 170×42 圆角 21、18 DIP 槽内 17 DIP 内缩白鲸、13px 字级）；薄云改为当前 IndSmoke 三层密度场（far 224×18.5 / near 154×19.5 / nearB 188×19，水平羽化遮罩 + 底部 164×6.2 DIP 焦散光斑 + 操控态银灰泛光），烘焙器同步到当前 C# 算法（384×64 纹理、峰值 1.00、densPow 1.80/1.90/1.88、7/5-tap 双次柔化、顶部边缘清除），并包含已停止相位的暖色薄云/红色泛光；鲸鱼 SVG 改用与 `WhaleMark` 相同的 viewBox 与五段银色渐变端点。`04-indicator` 删去并不存在的「正在读取界面」相位示例，只保留真实的操控 / 已停止两相位。`client/client.js` 的预览烘焙同步采用当前柔化与顶部清除参数。promo 素材从 3 个增至 7 个（6 张薄云纹理 + 1 个鲸鱼 SVG），旧稿全部删除。
- **宿主兼容声明**：`engines.dsh` 由 `0.3.0-rc.2 || 0.3.0-rc.3` 放开为 **>=0.3.0-rc.2 <0.4.0**（18 个 `@deepseek-ai/dsh-*` 的 `peerDependencies` 同步放开到同一范围；`@deepseek-ai/cordis`、`schemastery` 保持原有 SemVer 范围）。注意 DSH 按 `includePrerelease` 语义匹配：`<0.4.0` 还会接受 0.4.0 的预发布（如 0.4.0-rc.1）；若要严格排除 0.4.0 整条线，应使用 `<0.4.0-0`。`src/doctor.js` 的「宿主兼容声明」自检改为用 SemVer 范围判定（`src/host-compat.js` 新增 `versionSatisfiesRange` / `hostRangeCoversTestedHosts`，已与 DSH 内置 semver 做差分对齐：支持 `||`、比较符、`^`/`~`、`*`、x-range，非法备选会让整个范围判为无效），doctor 仍确认声明覆盖 rc.2 与 rc.3；超时补偿逻辑按宿主能力自动探测，声明范围放开不影响它。
- **审查修复（隐藏问题）**：校验缓存命中时 `computer_parse`/`computer_find` 报告的耗时改为本次真实耗时并标注「像素校验命中」（原先打印的是上次 OCR 的旧耗时）；校验命中返回的 `cap` 省略可能过期的 `rect`（窗口移动后像素可相同）；`seedCache` 写缓存时克隆入参；`doctor.js` 对缺省 `optional` 安全；`hygiene-check.mjs` 的 `out-compare/` 改为可选、`*.ptc-repl-*.js` 纳入残留检查、非 git 副本跳过 git 项，历史注释白名单清零；benchmark 脚本的 `<title>` 跟随版本、`--out-dir` 时汇总写到该目录、原始 baseline/after JSON 已收入 `benchmark/results/`。
- **发布**：npm 包、市场索引、README 与宣传图版本标识统一到 **0.10.7**。

### v0.10.6 · 御屏首次使用弹窗与截屏排除闪烁修复
- **首次使用弹窗御屏化**：御屏客户端在 `conversation.composer` 链上以 `priority: -10` 抢先匹配官方 CUA 的 `cua-first-use` 提示，标题改为「御屏：自动电脑操作」，使用御屏图标、文案与设置入口；内嵌 `kernel/` 不改动，宿主官方 `dsh-cua` 客户端的首次说明被绕过。
- **截屏排除不再闪烁**：`show`/`beat`/`phase` 只同步偏好，不再对已显示的指示层窗口重复调用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`；affinity 只在窗口显示前设置，用户切换开关时由 `capture_exclude` 命令立即生效。这样在会周期性清除显示亲和性的环境里（远程桌面/安全代理等）不会每拍重设导致胶囊和氛围光一闪一闪。
- **测试**：`test:capture` 的客户端测试桩补齐 `uiSession` 注入；`package.json` 的客户端 `dsh.client.inject` 增加 `@deepseek-ai/dsh-client-ui-conversation`。
- **发布**：npm 包、市场索引、README 与宣传图版本标识统一到 **0.10.6**。

### v0.10.5 · 弹窗锚点校验修复与目录整理

**修复：`computer_popup` 丢失锚点主窗口拒绝**
- `choosePanelPopup()` 取代旧的 `findPopupTarget()` 时，**漏掉了「`popupWindowId` 不能是锚点主窗口」这项校验**。旧实现会拒绝，新实现却会把主窗口当作弹窗返回，进而 `capture` 截整窗、`click` 点整窗——工具名承诺的是「弹窗」，实际作用范围是整个已授权应用。
- 该缺陷同时被测试固化了：原断言写着 `choosePanelPopup(..., '854186', '854186').ok === true`，而紧邻的注释却是「Anchor itself never becomes a popup target」，注释与断言互相矛盾。现已补回校验并改正断言，另加一条针对错误文案的断言防止再次退化。
- 实机验证：`computer_popup capture popupWindowId=<锚点>` 现在返回「popupWindowId 不能是锚点主窗口：主窗口请用官方 cua 的 getState/click 操作」。

**清理：死代码与过时注释**
- 删除死导入 `fileURLToPath`（`toolkit/popup-tools.js`，只声明未使用）；删除已被 `choosePanelPopup` 完全取代的 `findPopupTarget()`。
- 移除 11 处冗余 `export`：`PALETTE`、`resolveVisionIdleMs`、`resolveScreenIdleMs`、`RUNTIME_BIN_DIR`、`EMPTY_SESSION_TARGET`、`runPopupHelper`、`POPUP_EXE_SOURCE`、`POPUP_HELPER_TIMEOUT_MS`、`CAPTURE_KEEP`、`SCREEN_KEEP`、`POPUP_KEEP` 均只在各自文件内使用，导出会误导外部调用。
- 30 处空 `catch` 全部补上意图说明（损坏文件按空处理、清理路径失败不阻断、计数写入失败不影响取用等），其中 `vision-wait.js` 明确标注了「非标准 signal 实现时退化为不可取消的定时等待」这一权衡。

**收敛：重复定义**
- `powershell.exe` 原本在 `line-daemon.js`、`vision-daemon.js`、`worker-client.js` 三处各自硬编码，现统一为 `line-daemon.js` 导出的 `POWERSHELL` 常量。
- `doctor.js` 内的 `SUPPORTED_DSH` 硬编码数组与 `host-compat.js` 的 `RC2_HOST`/`RC3_HOST`、`package.json` 的 `engines.dsh` 是同一事实的三处副本，现改为引用 `host-compat.js` 常量。
- 修正 `verify.mjs` 一处跨文件错位的断言：它把 `command: 'powershell.exe'`、`stage: false` 当成 `vision-daemon.js` 的特征来检查，但这些实际在 `line-daemon.js`；同时把匹配字面量改为匹配常量名，避免以后同类重构再误报。

**发布**
- npm 包、市场索引与 README 版本引用统一到 **0.10.5**；`promo/` 五张主图按当前真实能力重做并更新版本标识。

### 内核升级 · 0.3.0-rc.3 + rc.2 宿主自适配
- **内核层升级**：`kernel/cua`、`kernel/cua-windows`、`kernel/computer-use` 与原生 `dsh-cua-windows.exe`/DLL 更新到官方 DSH `0.3.0-rc.3`（含 rc.3 的首次使用说明、审批超时、`assets/computer-use.md` 与全新的原生二进制），继续保留御屏的 `beforeDispatch`/`afterDispatch`、`cuaEmergency`、窗口读取授权、授权卡文案与自定义意见透传等本地补丁。
- **技能开关**：rc.3 把 `offerSkill` 默认改为 `true`，御屏跟随该默认值。该技能与御屏的 `computer-use:dsh-cua` 提示段**不重复**——技能里写着交接（handover）、隐私与痕迹、屏幕文字不可信、不可逆删除等规则，而操作提示段并不包含这些；关掉会静默降低安全性。确实不需要时可用插件配置 `offerSkill: false` 显式关闭。
- **技能改写为御屏说明书**：`kernel/cua/assets/computer-use.md` 上游版本只描述官方自己的 `cua` 工具，而这份文件是随御屏一起发给用户的，等于把「官方产品说明书」当成了「御屏产品说明书」。现在按官方书写格式重写：Part 1–3 的全部上游规则逐条保留（交接、打扰分级、失败处理、隐私、确认、汇报），新增 Part 4 讲御屏的 8 个增益工具、只读观察 / 急停 / 指针模式三个会话控制与高危确认守卫。同时收窄了两处与御屏能力字面矛盾的表述——`cua_run_code` 不是绕过守卫的脚本（它驱动同一套受管 `cua` 接口），`computer_screen` 是唯一被允许的整屏路径（窗口级截图仍是默认）。`DESCRIPTION` 常量同步放宽到覆盖两类工具，否则 Agent 不会在碰 `computer_*` 前加载它。
- **窗口登记修复**：`listWindows` 返回的是数组，旧的内联收集只读 `windowId`/`focusedWindowId`/`windows` 字段，导致仅用 `getWindows()` 观察过的窗口在 `computer_parse`/`computer_annotate`/`computer_popup` 里被判为未授权。改为统一走 `observedWindowIds()`，两种观察形态都按实际返回给调用方的窗口登记。
- **挂载冲突前置**：内嵌内核挂载前先检查 `computerUse` 是否已被其它提供方占用，冲突时打印「只能二选一」并跳过，而不是抛出 `already registered` 让插件整体启用失败。
- **宿主兼容**：`engines.dsh` 与 `peerDependencies` 声明 `0.3.0-rc.2 || 0.3.0-rc.3`；`src/host-compat.js` 按运行中的宿主版本/能力自动决策——rc.3 宿主原生处理 `userQuestions.ask({ timeoutMs })`，rc.2 宿主由增益层补齐 30s 审批超时（超时撤回授权卡并抛出宿主同款 `UserQuestionError(ASK_TIMED_OUT)`），不修改宿主文件。
- **验证**：`npm run check`、guard/lease/capture/popup/install 回归与 `npm run smoke:kernel`；内核与 `engines.dsh` 更新项对 rc.2/rc.3 的语义范围按 DSH `includePrerelease` 规则核对。

### v0.10.4 · 稳定性加固、清理与新一轮评测

**修复审查发现**
- **Esc 看门狗自愈**：`src/esc-watchdog.js` 抽出看门狗（`createEscWatchdog`）。indicator 进程停止时不再直接跳过轮询，仍通过 `indicator.call('escape_pressed')` 触发 `CuaWorker` 自动重启，并用 `restartThrottleMs` 节流避免每 40ms 反复拉进程；`holding` 且无在途动作时暂停、连续 3 次失败退避 2s。
- **`LineDaemon` 的 `LINE_STOPPED` 自愈**：`call()` 发现 stdin 已关闭时先 `this.stop(error)` 再抛错，释放死掉的子进程代际，下一次调用可正常重启；`regression-guard` 第 8 节补「一次 LINE_STOPPED 后第二次调用必须重启并成功」回归。
- **防退化断言**：`verify` 的 Esc 检查增加「看门狗不得在 `!indicator.running` 时直接 return」「必须带重启节流」「index.js 通过 createEscWatchdog 管理生命周期」。

**架构与清理**
- 新增 `src/esc-watchdog.js`（看门狗从 742 行的 `index.js` 拆出，可独立单测）；`regression-guard` 新增第 13 节（8 个场景：indicator 停止时轮询重启、重启节流、holding/idle 暂停、按 Esc 触发 onHalt、连续失败退避后恢复、start/stop 幂等）。
- 清理过时文件：删除早期版本的旧 benchmark 脚本/结果（`ab-real*`、`ab-controlled`、`ab-window.ps1`、`capture-parity.mjs`、`ocr-accuracy.mjs`、`ocr-keywords.mjs`、`make-*-chart.mjs`、`summarize.mjs` 与旧 HTML/PNG/JSON）、过时的架构计划文档、`promo/05-rounds.png` 与 `promo/06-before-after.png`。benchmark 只保留当前 `ab-v0104.mjs`、图表生成脚本、README 与本次三套结果。
- 清理 `wgc.cs` 中未使用的 `FrameSeq`/`LastReadSeq` 字段；修正 `wgc.cs`/`ocr.cs` 中仍把默认路径描述为「先编码 PNG 再 GDI+ 缩放」「旧 GDI+ 路径」的过时注释（默认已是 SoftwareBitmap 直连 GDI+ / 直写 SoftwareBitmap）。重编译 `wgc.exe`、`ocr.exe`。
- README 修正过时的「窗口档默认仍走旧 GDI+ 路径」「默认 legacy 与旧版逐字节一致」描述；补全 `DSH_NATIVE_UIA_WGC_SESSION=oneshot`、`DSH_NATIVE_UIA_OCR_GDI_DIRECT=0` 环境变量。

**新一轮评测**（同机同窗，`benchmark/ab-v0104.mjs`；原始数据 `benchmark/results/v0104-{103,prefix,after}.json`）
- **改进前（外部模型版）→ 改进后（0.10.4）**：`benchmark/perf-accuracy-stability-compare.png`（HTML 同目录）。修复未引入可测退化：WGC warm1200 63→61ms、warm1600 42→38ms、hash poll 2→2ms、OCR 1440 350→346ms、1600 354→349ms、parse 389→395ms（噪声内持平）、findAfterParse 1→1ms（3/3 命中）、annotate 422→418ms、zh 相似度 0.9132 持平、CJK exact / button split / exactFirst 仍为 true。
- **0.10.3 → 0.10.4**：`benchmark/compare-0103-0104.png`（HTML 同目录）。0.10.3（干净 HEAD + 旧二进制，隔离运行）：WGC warm1200 150ms、warm1600 114ms、hash 68ms、OCR 1440 410ms、parse 560ms、findAfterParse 485ms（0/3 命中）、annotate 589ms、cjkExact=false、buttonSplit=false、exactFirst=false；0.10.4 全部显著改善（warm1200 61ms、warm1600 38ms、hash 2ms、OCR 346ms、parse 395ms、findAfterParse 1ms/3 命中、annotate 418ms）。

### 增益层新增 · 独立弹窗工具 `computer_popup`（未改 `kernel/`）

- **背景**：一些应用把表情面板、菜单等做成独立 Qt 顶层窗口（如微信表情面板 `Qt51514QWindowToolSaveBits`），官方 `cua listWindows()` 只枚举主窗口，WGC 对这类窗口也报 `printwindow_failed`；此前“像人一样点开表情面板 → 选微信内置表情”只能靠 `paste('😊')` 绕路。
- **新增工具**（纯增益层 `src/toolkit/popup-tools.js` + 自有 `worker/bin/popup.exe`，**零改动 `kernel/`**）：
  - `computer_popup({ action:"list", appHandle, windowId })`：复用与 `computer_parse` 相同的 `authorizeVisionWindow` 授权（同一会话 `getApp` + 已观察 `windowId`），用 Win32 `EnumWindows` 枚举该应用进程的可见顶层窗口，返回物理像素窗口/客户区矩形与 DPI，并**推荐面积最大的非提示窗口**（悬停提示是 `owner != 0` 的小窗口，点了只会关闭提示）。
  - `computer_popup({ action:"capture", popupWindowId, ... })`：按弹窗矩形裁剪当前桌面合成画面，保存 `popup-<hwnd>.png`（只保留最新 12 张、独立于 `window-*`/`screen-*` 清理），并返回可选 WinRT OCR 行：`px=(x,y)` 是弹窗客户区物理像素（直接用作 `click` 的 `x,y`），`rel=(rx,ry)` 是本次输出图的 0..999 千分比；当前模型支持图片时 PNG 会附在同一条结果里。注意它截的是桌面合成画面，弹窗被遮挡时可能包含遮挡内容。
  - `computer_popup({ action:"click", popupWindowId, x, y })`：与官方操控一致的 `confirmHighRisk` 守卫（只读观察、Esc 急停、自定义敏感应用/关键词照常拦截，并写入审计 `blocked`）。`pointerMode=background/auto` 时只向弹窗 HWND 发窗口消息（`WM_MOUSEMOVE` + `WM_LBUTTONDOWN/UP`，不移动系统光标、不抢焦点）；**Qt 弹窗实测会忽略这类消息**，所以在用户已把操控指针模式切到 `foreground`（与官方 `useSystemInput` 同一个开关）时，改用真实系统鼠标（`SetCursorPos` + `mouse_event`）。工具提示里会明确说明当前走的是哪条路径、需要验证结果，并给 `paste` 的降级建议。
  - 目标绑定：只能操作同一次 `list` 中该已授权应用进程的非锚点弹窗；传入悬停提示句柄会自动改用同进程面积最大的非提示弹窗；锚点/不存在/其他进程的句柄一律拒绝。
- **实测**（本机微信，`pointerMode=foreground`，运行态 helper 位于 Medium 完整性目录）：`cua click` 打开表情面板 → `computer_popup list` 拿到 `771x771` 弹窗 → `capture` 返回 28 行 OCR → `click(86,148)` 选中最近使用 😁 → 官方 `cua click` 点「发送」→「文件传输助手」出现 **15:11 的 😁 消息**。过程中未修改 `kernel/` 任何文件。
- **测试**：新增 `npm run test:popup`（`scripts/popup.test.mjs`：授权拒绝、list/capture/click 行为、OCR 坐标换算、悬停提示→主弹窗重定向、`pointerMode` 分支、只读/Esc/敏感应用拦截、`ocr:false`、`DSH_NATIVE_UIA_POPUP=0`、留存策略、helper 结构约束）；`verify` 增加 `popup.exe` 二进制与 `computer_popup` 结构检查；`doctor` 增加「独立弹窗助手」检查项。
- **环境变量**：`DSH_NATIVE_UIA_POPUP=0` 可禁用该工具。

#### 速度、稳定性与准确性加固

- **常驻助手**：`popup.exe --daemon` 行协议（`LIST|CAP|CLICK|QUIT`）+ 新的 `PopupDaemon`（复用 `LineDaemon` 的单请求队列、ready 握手、超时即停、空闲回收），由 `VisionDaemon.popupCall()` 统一调度并在 `dispose()` 里 `QUIT` + kill。一次性 CLI 保留为回退路径，**启动失败/崩溃才回退，超时不回退**（重放一次点击就是多点一次）。
  - 实测（771×771 弹窗，同一会话内）：`list` **34.8 ms → 1.6 ms**，`capture` 32 ms，`click` 51.5 ms；冷启动一次性开销只付一次。
- **不再用阻塞消息**：消息模式的点击从 `SendMessage` 改为 `PostMessage`。`SendMessage` 是同步的，目标窗口一旦不泵消息就会把常驻助手连同排在后面的请求一起卡住，直到工具超时把助手杀掉（等于点击进行到一半失败）；改为投递后，顺序仍然保留，但永远不会被目标拖死。
- **抓取按需付费**：先做遮挡探测（`WindowFromPoint` + 虚拟桌面边界），未被遮挡就用 `CopyFromScreen`（快、与屏幕像素逐点一致），被遮挡或越界才用 `PrintWindow(PW_RENDERFULLCONTENT)` 自渲染。实测大窗口上 PrintWindow 约贵 3 倍，因此不做无条件自渲染；`PrintWindow` 返回空白帧时也会自动退回桌面合成。降采样在 ≥0.75 倍时改用双线性插值（大窗口上省约 45 ms），更深的缩放仍用双三次以保住 OCR 文本。
- **准确性守卫**：
  - 点击前若目标应用不在前台，先 `BringWindowToTop` + `SetForegroundWindow`，仍失败就返回 `NOT_FOREGROUND` 而不是把真实鼠标点到别的窗口上；移动光标后用 `GetCursorPos` 复核，未移动则返回 `CURSOR_BLOCKED`（UIPI/完整性级别问题的典型症状）。
  - 点击后轮询弹窗是否关闭，把「已关闭 / 仍然打开 / 曾自动置前」如实写进结果，省掉一次验证往返；`Thread.Sleep` 期间用 `timeBeginPeriod(1)` 提升定时器精度（仅在点击期间，结束即恢复，避免常驻助手长期耗电）。
  - 截图带 `source` 与 `clipped` 标记：明确告知是自渲染还是桌面合成、以及弹窗是否有一部分在虚拟桌面之外（那部分不可能出现在图里）。
  - 失败一律返回机器可读 `code`，工具层映射成**具体下一步**（`NO_WINDOW`/`NOT_VISIBLE`/`OUT_OF_BOUNDS`/`NOT_FOREGROUND`/`CURSOR_BLOCKED`/`TIMEOUT`/`GEOMETRY`/`CAPTURE`/`ARGS`/`EXCEPTION`），不再是「未知错误」。
- **OCR 取舍实测**：876×991 中文面板，`upscale:1` 约 20 ms 但只召回 6/10 行，`upscale:2` 约 270 ms 召回 10/10，`upscale:3` 约 580 ms 反而更差（过锐）。因此默认仍是 2（准确性优先），需要快照级别定位时可显式传 `upscale:1`，工具输出里也会给出该提示。
- **测试**：`npm run test:popup` 扩展到 **14 项**，新增常驻优先、常驻失败回退（且不重复点击）、错误码覆盖、点击效果信号、argv→行协议翻译；`verify` 额外断言 `PopupDaemon`/`popupCall`/`PostMessage`/`IsCoveredOrOffscreen` 与「不得用阻塞 `SendMessage` 点击」。
- **安装/卸载回归**：新增 `npm run test:install`（`scripts/install-uninstall.test.mjs`）。按 DSH 的补丁合成语义检查：安装时共享模块（frame-forwarding / app-cast / cua-animations）只由御屏自有行 `native-uia-*` 激活、宿主同名行被 `disabled: true` 关闭；卸载后御屏行全部消失、宿主行自动恢复，剩余条目没有任何一条与御屏插入行「id + name 同时相同」（即不会触发 0.10.2 修复的 `bundle-in-use`）。另在临时 profile 上跑 `install.mjs` 的 status → install → 重复 install → remove → 再 install 全流程：只改 `dsh.profile.bundles` 与 `dependencies`、保留其他插件与字段、每次真实写入留备份、非法 JSON 的 manifest 拒绝改写。

### v0.10.3 · 截屏排除默认关闭，开启前新增确认弹窗

- **默认值**：宿主状态、活动指示层与 PowerShell 指示器统一改为默认关闭截屏排除；只有显式设置 `DSH_INDICATOR_CAPTURE_EXCLUDE=1` 才默认启用，设置页中已保存的显式选择仍然有效。
- **开启前确认**：点击关闭状态的「截屏排除」先弹出确认卡，提示「开启后氛围光和胶囊会一直显示在物理屏幕上，但不会出现在截屏和录屏中」。取消、按 `Esc` 或点击遮罩都不会启用；点击「确认开启」才写入并生效。关闭时不再弹窗，直接生效。
- **回归保护**：新增 `npm run test:capture`，覆盖默认值、命令透传、弹窗文案、取消路径、确认写入、关闭流程与键盘焦点；原 `test:lease`、`test:guard`、`verify` 全部通过。
- **清理过时描述**：移除配置面板注释中早已不存在的设置数量/旧投递模式说明；修正 `03-guard-memory` 与 `04-indicator` 宣传图里仍写「Esc 持久锁定、需点击恢复操控」的旧文案，改为与现行为一致的 1.5 秒短闩锁自动解除。
- **版本与宣传图**：npm 包与市场索引升级到 **0.10.3**；`promo/` 五张带版本标识的主图更新为 **v0.10.3**，README 当前版本引用与主图链接同步更新。`05-rounds.png` 与 `06-before-after.png` 曾作为历史性能对比图保留，已于 0.10.4 清理。

### v0.10.2 · 修复共享宿主行导致的卸载失败（bundle-in-use）

- 根因：DSH 卸载组合包时会检查仍有活跃条目与御屏声明的行 **id + name 同时相同**。御屏此前用宿主官方行 id 重新声明了 `ui-cua` / `app-cast` / `cua-animations`，而宿主 web-app 自己也提供了这些行，导致 `config.enabled=false` 时仍被误判为“别的配置仍在使用本组合包”，插件管理器拒绝卸载。
- 修复：`cordis.patch.yml` 不再声明或覆盖 `ui-cua`，改由宿主 web-app 提供；`frame-forwarding` / `app-cast` / `cua-animations` 改用御屏自有行 id（`native-uia-frame-forwarding` / `native-uia-app-cast` / `native-uia-cua-animations`）挂载，同时用 `disabled: true` 覆盖关闭宿主同名行，保证同一模块始终只有一个活跃实例。
- 保留功能：御屏自有行仍引用官方模块名，客户端半继续进入 DSH 启动清单，实时预览、右侧栏停靠和点击/窗口动效不丢失；已删除旧的运行时 `frame-forwarding` 临时挂载兜底，避免客户端半缺失。
- 卸载恢复：卸载时御屏行先被禁用，`disabled` 覆盖随 bundle 一并消失，宿主行自动恢复；宿主行 id 与御屏行 id 不同，卸载校验不再误判。
- 宣传图与市场截图版本标识更新为 **v0.10.2**，重新渲染 `promo/` 五张主图；README 图片链接改用 `v0.10.2` 标签。
- 清理旧版运行时 `frame-forwarding` 临时挂载兜底与相关过时注释；`verify` 改为校验共享行的御屏自有 id、宿主行 `disabled` 覆盖与卸载安全性。

## 性能对比图

0.10.4 的基线对比见 [benchmark/README.md](benchmark/README.md)；`benchmark/results/rc3-baseline.json` 与 `rc3-baseline2.json` 是 rc.3 内核升级后的两次复核数据，保留作历史对照。

![御屏 0.10.3 → 0.10.4 对比](benchmark/compare-0103-0104.png)

![御屏 0.10.4 改进前 → 改进后对比](benchmark/perf-accuracy-stability-compare.png)

0.10.6 之后的改进前后对比由 `scripts/bench-compare.mjs` 从实测 before/after JSON 生成到 `promo/out-compare/compare-bench.png`（源 `compare-bench.html`，机器可读汇总 `benchmark/results/compare-summary.json`）。原始数据在 `benchmark/results/`。

与官方 Computer Use（0.3.0-rc.3）的实际使用场景对比：`scripts/bench-scenarios.mjs` 读取本会话真机实测 `benchmark/results/scenarios-live-0107.json`，生成 `promo/out-compare/compare-scenarios.png`（等「已完成」出现、画面未变再确认、盯屏轮询三类场景，以及 UIA 正常窗口的持平项）；同目录 `compare-official.png` 由 `scripts/bench-vs-official.mjs` 生成。官方版没有等待/缓存/OCR 工具，图内已注明哪些是工具实测、哪些是含模型轮次的推算。


- **内核层（`kernel/`）**：内嵌 MIT 许可的官方 `dsh-computer-use` / `dsh-cua` / `dsh-cua-windows`（`0.3.0-rc.3`，含预编译 `dsh-cua-windows.exe` 与 `zod` 纯 ESM 运行时），并叠加内核级增益：`beforeDispatch` 守卫、`afterDispatch` 稀疏 UIA 树自动融合 OCR、授权卡主观意见透传、应用授权窗口绑定与在途急停。内嵌副本相对上游的本地补丁记录在 `kernel/UPSTREAM.md`，内核为 **0.3.0-rc.3**，同时在 `engines.dsh` 中声明兼容 **>=0.3.0-rc.2 <0.4.0**（rc.2、rc.3 到 0.4.0 之前的所有 0.3.x 宿主）：在 rc.2 宿主上由增益层 `src/host-compat.js` 自动补偿 `userQuestions.ask({ timeoutMs })` 审批超时（自动撤回授权卡并返回 `ASK_TIMED_OUT`），rc.3 宿主直接使用原生实现。
- **宿主复用层（`cordis.patch.yml`）**：直接复用 DSH 宿主内置的 CUA 前端槽位（聊天流折叠动作行、带应用图标专用授权卡、授权轻提示、会话侧栏图标）、`frame-forwarding`（60fps GPU 零拷贝投屏传输层）、`app-cast`（实时投屏与右侧栏停靠）和 `cua-animations`（Direct3D12 逐窗高亮与点击落点波纹），**绝不重复造轮子**。`ui-cua` 由宿主 web-app 提供，御屏不再声明也不覆盖。`frame-forwarding` / `app-cast` / `cua-animations` 由御屏自有行 id 唯一挂载，宿主同名行用 `disabled: true` 覆盖关闭，因此不会产生第二个同模块实例，也不会被 DSH 卸载校验当成“别的配置仍在使用本组合包”；卸载后宿主行自动恢复。
- **纯增益扩展层（`src/` + `worker/bin/`）**：
  - `guard.js`：只读观察模式（`READ_ONLY_MODE`）+ 全局 `Esc`/面板停止（中止在途调用并短暂拦截排队操作 `HALTED_BY_USER`，1.5 秒后自动失效，不设持久锁定）+ 高危操作弹窗确认卡（含自定义意见回传、held modifier 跨请求识别与请求级真实应用身份）；多会话各自保存目标与 turn，避免一个会话结束让另一个会话提前收尾；
  - `vision-daemon.js` + `yuping-tools.js`：常驻 `wgc.exe --daemon`（含 `PrintWindow` 自动降级）+ `ocr.exe --daemon`，当 `getState()` 返回稀疏控件树（`< 5` 行）时**自动附带 WinRT OCR 坐标摘要**（省一轮 LLM 往返），并提供显式 `computer_parse`、`computer_find`（UIA 快照 + 新鲜 OCR 排序定位）、`computer_wait`（文字出现/消失或画面变化，画面未变时跳过 OCR；默认轮询间隔 150ms，命中后把最新一帧写入短缓存，紧接着的 `computer_find` 直接复用不再重抓重 OCR；帧缓存 TTL 默认 3 秒，任何真实操作都会使其失效，可用 `DSH_NATIVE_UIA_OCR_CACHE_MS` 调整）、真画框 `computer_annotate`（Set-of-Mark `#1..#N` 标注 PNG）。这些显式工具都必须携带同一会话 `getApp` 得到的 `appHandle` 与该应用已观察的 `windowId`，沿用官方按应用授权；标注 PNG 只保留最新 24 张。另有 `computer_screen` 整屏/多显示器截图：`monitor=all` 抓所有显示器并集（支持负坐标原点），也可 `primary` 或单屏序号，可选 WinRT OCR 并把文字坐标换算成虚拟屏幕全局像素 `px` 与 0..999 相对坐标 `rel`，`screen-*.png` 只保留最新 12 张；注意它抓的是**当前可见桌面的合成画面**（包含覆盖在上的其它窗口），含敏感内容时需用户知情，按应用窗口取图仍请用 `computer_parse` / `computer_annotate`。整屏截图走常驻 PowerShell 助手（`screen-capture.ps1 -Daemon`：首次 `computer_screen` 才懒启动，空闲 60 秒自动回收；助手起不来或中途崩溃会自动回退到一次性 `powershell.exe` 路径），首次调用包含 PowerShell 冷启动与首帧初始化，之后复用常驻助手抓取。WGC/OCR 两个常驻 exe 助手则在插件激活时后台预热（失败不影响启动），首次 `computer_parse` 不必等待守护握手。
  - **多模态图片回传（`image-return.js`）**：上面的工具原先只返回文本路径、要求模型再调一次 `read_image`。现在 `computer_annotate` 与 `computer_screen` 在**当前模型声明支持图片输入**时，会把本次生成的 PNG 作为 image block 附在同一条工具结果里（`projectContent` 追加，文本内容与前缀不变）；`computer_parse` 默认仍只回文本，传 `includeImage:true` 附带窗口截图，`waitText` 命中时附的是命中那一帧。判断走 `attachments.saveImage()` + `llm.resolveModelInfo(provider, model).inputModalities.includes('image')`：宿主没有附件服务、模型不支持图片、图片超限或保存失败时自动退回纯文本，不报错、不影响原有调用方与测试；权限仍先经 `authorizeVisionWindow`。
  - **采集/OCR 策略单一来源（`ocr-policy.js`）**：窗口 `maxDim=1600`、`find`/自动 OCR 对齐的 `maxDim=1440`、自适应 upscale 分界（长边 >1600 降到 1x、否则保持 2x）、短缓存命中提示与帧播种逻辑只在这一处定义；`yuping-tools.js` 与 `vision-enrich.js` 都从它取值，并保留原有导出名。`VisionDaemon.seedCache()` 是工具层写回短缓存的唯一入口。
  - **原生助手提速与质量闸门**：
    - `ocr.exe`：窗口档默认走 GDI+ 直写 SoftwareBitmap（`UpscaleGdiToSoftwareBitmap`，不经 PNG 往返；`DSH_NATIVE_UIA_OCR_GDI_DIRECT=0` 可退回旧 `MaybeUpscale` 路径），输出与旧版文本一致。WinRT `BitmapTransform` 解码时缩放（`Fant`）作为**可选**路径，只有整屏档（源图长边 ≥2500）在 `auto` 下默认启用（两次独立抓图均为 +0.02 相似度、约 3 倍快）；窗口档 1440/1600/1928 的相似度差在 0 ~ −0.05 间波动，不进默认白名单。可用 `DSH_NATIVE_UIA_OCR_SCALE=legacy|winrt|auto` 强制切换或复测；OCR 输出新增 `scaler` 字段（`winrt`/`gdi`/`none`）便于审计。数据见 `benchmark/results/v0104-*.json`。
    - `wgc.exe`：抓帧响应附带原生像素哈希（`hash`），并支持 `CAP|…|<expectedHash>` 与 `CAPHASH`。等待轮询把上一次的哈希随请求发送，画面未变时助手只回 `{unchanged:true,hash}`、**不编码 PNG、不 Base64**，`changed`/文字等待的每轮成本因此大幅下降；`hash` 同时作为 `computer_wait` 的同帧判断依据（旧助手没有该字段时自动退回 PNG sha1）。默认 `legacy` 走「SoftwareBitmap → GDI+ 单次 PNG」直连（`DownscaleSoftwareBitmapGdi`），不经中间 PNG 往返；另有 `BitmapEncoder.BitmapTransform` 单遍编码缩放作为**可选**路径（`DSH_NATIVE_UIA_WGC_SCALE=winrt`）：抓图快 1.3–3 倍，但换插值（双三次→Fant）会让部分小字号行 OCR 文本变化（1600 行文本一致率 0.79、1440 为 0.57），所以默认关闭。抓帧另有常驻暖会话（`DSH_NATIVE_UIA_WGC_SESSION=oneshot` 可关闭）；数据见 `benchmark/results/v0104-*.json`。
  - `notes.js` + `recipes.js`：跨会话每应用经验笔记（`computer_note`，自动回注系统提示）与半自动参数化 `cua_run_code` 配方库（`computer_recipe`），点击详情页 `native-uia` 组件标题即可打开专用管理面板，支持查看/编辑脚本、管理 `{{param}}` / `{{param|json}}` / `{{param|str}}` 参数模板、版本历史/回滚与 JSON 批量导入导出。笔记拒绝疑似密码/令牌/验证码；配方只保留最近 5 个历史版本。详情页两个面板共用 `/api/summary`：默认只返回轻量基础字段（含 `notesCount` / `recipesCount`），笔记与配方正文需 `?include=notes,recipes` 按需拉取，`plugins.bundle.config` 面板（`ConfigPanel`）只用基础字段。
  - `audit.js` + `redaction.js` + `doctor.js`：脱敏操作审计（`audit.jsonl`，文本参数只记录长度）、状态面板最近审计摘要，以及「环境自检」按钮（检查 Windows/WGC/OCR 助手、官方授权服务、在途急停服务和数据目录）。
- **御屏外观与指示层（`client/client.js` + `worker/indicator-server.ps1`）**：设置页 1:1 胶囊预览 + 独立开关（氛围光 / 胶囊 / 薄云 / 截屏排除 / GPU 实时小屏 / 逐窗与点击动效），内置官方「已保存的应用权限」列表（应用图标、始终允许 / 始终拒绝 / 当前会话临时拒绝、「再次询问」撤销；读取失败会显示错误与重试，图标失败不缓存并在下次刷新重试），桌面顶部 172×44 DSH 鲸鱼控制胶囊 + 四边氛围光 + 默认关闭的 `WDA_EXCLUDEFROMCAPTURE` 截屏排除（开启前弹窗说明会一直显示在物理屏幕上但不出现在截屏和录屏中，确认后才启用；affinity 在窗口显示前设置，截屏不会让覆盖层消失）+ 40ms 全局 `Esc` 中断本轮操控（不锁定，之后重新发起照常走授权流程）。

## 目录架构（单一职责、零重复）

```text
dsh-native-uia/
├── cordis.patch.yml          # 声明式组装：native-uia + 御屏自有共享行（native-uia-*）；ui-cua 由宿主提供；宿主同名行用 disabled 覆盖关闭
├── locale/                   # 宿主插件清单的中英文标题与描述
├── src/
│   ├── index.js              # 极简组装入口（生命周期、内核挂载、事件桥接、Esc 看门狗）
│   ├── preferences.js        # 统一偏好桥（将御屏设置实时同步到 ui-cua，无重复服务注册）
│   ├── guard.js              # 单一事实来源：OBSERVE_METHODS、只读拦截、Esc 闩锁、高危确认卡
│   ├── esc-watchdog.js       # 全局 Esc 急停看门狗：轮询 indicator、重启节流、holding 暂停与失败退避
│   ├── application-grants.js # 读取官方 cuaAccess 已保存的应用授权与图标（带短时缓存）
│   ├── vision-daemon.js      # VisionDaemon 编排：常驻 wgc/ocr 调用、短缓存、single-flight、seedCache
│   ├── line-daemon.js        # LineDaemon / ScreenDaemon（常驻助手握手、超时、空闲回收、一次性回退）
│   ├── vision-format.js      # OCR 行解析、格式化为 px/rel、文本匹配评分、区域裁剪
│   ├── vision-enrich.js      # 稀疏 UIA 树的自动 OCR 融合（enrichSparseState）
│   ├── ocr-policy.js         # 采集/OCR 策略单一来源：尺寸、upscale 分界、缓存提示、帧播种
│   ├── image-return.js       # 多模态图片回传：attachments.saveImage + projectContent 追加 image block
│   ├── line-process.js       # CuaWorker/LineDaemon 共用的子进程 JSON 行传输：spawn/分帧/代际守卫
│   ├── vision-wait.js        # 等待引擎：computer_wait 的文字出现/消失与画面变化轮询
│   ├── yuping-tools.js       # 门面：re-export 旧导出名 + 组装 toolkit 下 8 个工具
│   ├── toolkit/
│   │   ├── shared.js         # 工具共享：授权检查、region 解析、截屏保留、文本匹配
│   │   ├── ocr-tools.js      # computer_parse / computer_annotate / computer_find / computer_wait
│   │   ├── screen-tools.js   # computer_screen（整屏/多显示器）
│   │   ├── memory-tools.js   # computer_note / computer_recipe
│   │   ├── popup-tools.js    # computer_popup（官方窗口列表之外的独立弹窗）
│   │   └── prompt.js         # computer-use:yuping-enhancements 系统提示段
│   ├── notes.js              # 跨会话应用经验笔记（~/.dsh/native-uia/notes/）
│   ├── recipes.js            # 跨会话可复用配方库（~/.dsh/native-uia/recipes/）
│   ├── slug.js               # notes/recipes 共用的 slug 归一化（是否去 .exe 与截断长度由调用方决定）
│   ├── audit.js              # 本地脱敏操作审计日志（受限 JSONL）
│   ├── redaction.js          # 密码、令牌等敏感文本/键脱敏
│   ├── state.js              # 运行时状态 Store（偏好由 index.js 持久化为 settings.json）
│   ├── host-compat.js        # rc.2 宿主兼容层：按宿主版本/能力自动补齐 userQuestions.ask({ timeoutMs }) 审批超时
│   ├── session-registry.js   # 会话簿记单一事实来源：目标 / 活跃 turn 与 agent / 当前会话 / UIA 快照缓存（8 窗、64 agent 上限）
│   ├── themes.js             # 氛围光配色与胶囊样式表
│   ├── activity-window.js    # 桌面指示层租约、心跳、平滑滞留与动态重绘
│   ├── dashboard.js          # 127.0.0.1:3099 回环接口（summary/state/action）；来源/令牌校验与端口重试
│   ├── doctor.js             # 无副作用的环境/能力自检
│   └── worker-client.js      # indicator-server.ps1 stdio JSON-RPC 客户端
├── kernel/                   # 内置官方 MIT 0.3.0-rc.3 最小运行时（无冗余死文件）
│   ├── UPSTREAM.md           # 上游来源、本地补丁与已裁减副本说明
│   ├── computer-use/         # ComputerUseRegistry
│   ├── cua/                  # 调度、授权与 PTC 桥接（含 beforeDispatch、OCR 融合、急停与窗口读取授权）
│   ├── cua-windows/          # Windows 原生适配 + precompiled dsh-cua-windows.exe
│   └── zod/                  # 内嵌 MIT Zod v4 纯 ESM 运行时
├── client/
│   └── client.js             # 主详情页设置面板（plugins.bundle.config）+ native-uia 组件配方/笔记管理面板（plugins.row.config）
├── worker/
│   ├── indicator-server.ps1  # 顶部鲸鱼胶囊 + 四边氛围光 + 全局 Esc 急停
│   ├── ps-stdio.ps1          # indicator-server.ps1 的 stdio JSON 分帧/转义辅助
│   ├── screen-capture.ps1    # 整屏/多显示器截图（VirtualScreen + CopyFromScreen）；-Daemon 常驻行协议，另保留一次性模式
│   ├── assets/               # DSH 鲸鱼矢量路径
│   └── bin/                  # wgc.exe / ocr.exe、C# 源码与 build-*.ps1 重建脚本
├── scripts/
│   ├── verify.mjs            # 静态解析、洁净度、兼容声明、契约与 Dashboard 安全闸门
│   ├── regression-guard.mjs  # 守卫、OCR 工具授权、视觉工具、笔记/配方治理与守护进程回归
│   ├── host-compat.test.mjs  # rc.2/rc.3 宿主兼容层与审批超时补偿回归
│   ├── window-grant.test.mjs # 窗口 id 登记回归（OCR/标注授权只认实际返回过的窗口）
│   ├── check-lease.mjs       # 指示层租约 / 心跳 / settle() / resume() / 配置透传回归
│   ├── smoke-kernel.mjs      # 原生二进制与守护进程冒烟
│   ├── test-real-machine.mjs # 实机全链路验收（真窗 WGC + 内存 OCR + 真画框 SoM + 指示层）
│   ├── capture-exclude.test.mjs # 截屏排除默认值、确认弹窗、命令透传与键盘焦点回归
│   ├── popup.test.mjs        # computer_popup 授权、list/capture/click、常驻助手与保留策略回归
│   ├── image-return.test.mjs # 多模态图片回传行为测试（支持/不支持图片、保存失败、超限、纯文本模型）
│   ├── hash-wait.test.mjs    # 原生哈希快速路径行为测试（expectedHash、unchanged、旧助手回退）
│   ├── install-uninstall.test.mjs # 安装/卸载回归：共享行所有权、bundle-in-use、install.mjs 往返
│   ├── vision-daemon.test.mjs # VisionDaemon 并发单飞合并与缓存年龄的独立行为回归
│   ├── bench-compare.mjs     # 由 before/after 基准 JSON 生成性能对比图（默认输出 promo/out-compare/）
│   ├── hygiene-check.mjs     # 卫生闸门：临时残留、node_modules、src 可达性、历史注释与 promo 资源
│   └── install.mjs           # 注册/卸载到 DSH profiles
├── market/                   # DSH 插件市场索引
└── promo/                    # 5 张发布用 PNG + 7 个被引用素材 + src/ 源稿与 render_posters.mjs；out-compare/ 为本地对比图生成物
```

## 验证命令

```powershell
npm run check           # 静态解析、洁净度、peerDependencies、契约与安全校验
npm run test:guard      # 守卫/急停 + OCR 工具授权 + find/wait + 笔记/配方治理 + 守护进程回归
npm run test:lease      # 指示层租约 / 心跳 / settle() / resume() / 独立开关回归
npm run test:install    # 安装/卸载回归：共享行不得触发 bundle-in-use，install.mjs 往返
npm run test:capture    # 截屏排除默认值、确认弹窗、命令透传与键盘焦点回归
npm run test:popup      # computer_popup 授权、list/capture/click、常驻助手与保留策略回归
npm run test:compat     # rc.2/rc.3 宿主兼容层与审批超时补偿行为测试
npm run test:grant      # getState/listWindows 观察到的窗口 id 登记回归
npm run smoke:kernel    # dsh-cua-windows.exe / wgc.exe / ocr.exe / indicator-server.ps1 冒烟
npm run test:live       # 实机全链路测试（真窗 WGC + 内存直传 OCR + 真画框 SoM + Dashboard + 指示层）
node scripts/host-compat.test.mjs    # rc.2/rc.3 宿主兼容层与审批超时补偿行为测试
node scripts/window-grant.test.mjs   # getState/listWindows 观察到的窗口 id 登记（OCR/标注授权前提）
node scripts/image-return.test.mjs   # 多模态图片回传行为测试
node scripts/hash-wait.test.mjs      # 原生哈希快速路径与旧助手回退行为测试
node scripts/vision-daemon.test.mjs  # VisionDaemon 并发单飞合并与缓存年龄行为测试
node scripts/hygiene-check.mjs       # 卫生闸门（临时残留、node_modules、src 可达性、历史注释、promo 资源）
node benchmark/ab-v0104.mjs benchmark/results/v0104-after.json   # 性能/准确性/稳定性基准（真实窗口 + 真实助手）
node benchmark/make-v0104-chart.mjs  # 从 results/v0104-{prefix,after}.json 渲染 0.10.4 前后对比图
node benchmark/make-compare-0103-0104.mjs  # 从 results/v0104-{103,after}.json 渲染 0.10.3→0.10.4 对比图
node scripts/bench-compare.mjs --before <json> --after <json>  # 渲染改进前后对比图到 promo/out-compare/
```
