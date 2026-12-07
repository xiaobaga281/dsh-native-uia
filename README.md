# 御屏 · dsh-native-uia

给 DeepSeek Harness（DSH）桌面端加 **Windows 原生 computer-use**：以 UI Automation 控件树为主观测通道，纯文本模型就能看懂并操控桌面；动作后台投递（默认不动鼠标、不抢焦点），一次调用批量执行、逐步校验，成功的批次自动存成可回放配方。当前版本 **0.8.2**。

![御屏 · dsh-native-uia — Windows 原生 UIA 电脑操控](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.8.1/promo/00-hero.png)

### 宣传图：机制与指示层

| 先读树，再动手 | 一批，一步，一验 |
|---|---|
| UIA 控件树是主观测通道，纯文本模型也能把 `e12` 对到“新建文件夹”。 | `prepare_batch → commit_batch → verify* → computer_replay`，成功批次自动存配方。 |
| ![控件树](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.8.1/promo/02-tree.png) | ![批次](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.8.1/promo/03-batch.png) |

| 172 × 44 的呼吸 | 封面 |
|---|---|
| 顶部胶囊、20° 尾鳍、三层丝状薄云、双层丝滑过渡边缘光。 | 御屏与 `dsh-native-uia` 包名。 |
| ![指示层](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.8.1/promo/04-indicator.png) | ![封面](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.8.1/promo/01-cover.png) |

图片源文件与可复改的 HTML/CSS 在 `promo/`。

- 运行要求：Windows 10/11（UI Automation 客户端走 .NET Framework，由 PowerShell 5.1 承载），DSH 桌面端，Node ≥ 18。
- 组成：`src/`（DSH 插件主进程：工具定义、策略、状态、面板服务）、`worker/`（两个 PowerShell 进程：`uia-worker.ps1` 观察与投递，`indicator-server.ps1` 屏幕指示层）、`client/`（面板）、`scripts/`（闸门与回归）。

## 1. 能力一览（23 个工具）

| 域 | 工具 | 做什么 |
|---|---|---|
| 观察 | `computer_windows` | 列出顶层窗口的**扁平清单**（windowId、标题、矩形、屏索引、前台标记、提权标记），并附显示器清单（物理坐标、工作区、DPI 缩放、主屏） |
| | `computer_system_tree` | **有界桌面系统树（后台只读）**：桌面 → 顶层窗口 → 每窗少量直接子节点；窗口数 / 每窗子节点 / 总节点三重封顶，不铸 ref、不抬窗、不抢焦点、不动鼠标；先看全景，再 `computer_snapshot windowId=…` 下钻。截断时回 `partialReason`（`maxWindows` / `maxNodes` / `childrenPerWindow`） |
| | `computer_snapshot` | 读窗口的 UIA 树，回可操作元素、短 ref（e1、e2…）与**节点状态**（toggle / selected / expanded / range / scroll）；新增 `help` / `accel` / `accessKey` / `itemStatus` / `localizedType` / `focus` / `password` 辅助字段。`depth` 浅扫、`maxNodes`（默认 600，可到 2000）、`compact`、`view`（control / raw / content）、`root`（只扫某个 ref 的子树）、`materialize`（auto / walker / bulk）、`includePopups`（默认开，同窗附属弹窗 / 右键菜单 / 下拉框一并入树，节点标 `popup`）。回 `materializeReason`；状态补读预算耗尽时回 `stateBudgetExhausted`，逐节点标 `state-missing`；目标进程提权时回 `elevated` |
| | `computer_find_text` | 在窗口（或 `within` 指定的子树）里按子串、精确、**正则**或 **controlType** 找元素，回 ref 与中心坐标；`caseSensitive` 可控，`includePopups` 默认并入同窗弹窗 |
| | `computer_parse` | 控件树 + OCR 合并成带坐标的文字描述（Canvas/游戏兜底）；`lang` 可指定 OCR 语种（如 `zh-Hans-CN` / `en-US` / `ja`），省缺按系统自动选 |
| | `computer_capture` | 窗口/屏幕截图（PNG，可裁 `region`）；`annotate:true` 在窗口截图上叠 **Set-of-Mark** 编号框并回图例，视觉模型可直接挑 ref |
| 动作 | `computer_act` | 对一个 ref 做一个 UIA 动作：invoke / set_value / toggle / select / **deselect / add_to_selection** / expand / collapse / scroll_up / scroll_down / **scroll_to** / **set_range** / focus / text_append；可选 `verify` 校验 |
| | `computer_run` | 批次：先 `prepare_batch` 逐段校验（ref 是否仍有效、元素是否可用），再 `commit_batch`；`lazy` 逐段解析；重复看门狗（3 次落空 / 4 次重复即停）；`lazy:true` 时同批可混指针与键盘步 |
| | `computer_wait` | 等元素出现/消失、名称/值变化、静止（`no_change`）、启用状态、窗口出现/消失/标题变化 |
| | `computer_resolve_window` | 按 windowId / pid / 标题 / 正则 / 类名解析窗口 |
| | `computer_replay` | 按名字回放已保存的配方（`names:"list"` 列出，支持 `windowId`/`lazy` 覆盖与跨重启自动重绑窗口） |
| 指针/键盘 | `computer_click` | 点击：`ref` + 左键单击默认走 **UIA 后台**（Invoke / Toggle / Select / Expand），不动鼠标、不抬窗、不抢焦点；`background:false` 才走物理指针。右/中/双击/三击/修饰键仍走物理路径 |
| | `computer_drag` | 按下—拖动—释放；`ref` → `toRef`，或任意 `x/y` 组合 |
| | `computer_scroll` | 物理滚轮：`ref`（滚在元素中心）或 `x/y`、方向、格数、修饰键；后台滚动优先用 `computer_act` 的 `scroll_up/scroll_down/scroll_to` |
| | `computer_type` | 输入文本（≤ 4000 字）：带 `ref` 时优先 **UIA ValuePattern 后台写入**（不动鼠标、不抢焦点、不改剪贴板）；无 ref 才走键盘逐键或剪贴板粘贴 |
| | `computer_key` | 物理组合键（如 `ctrl+s`、`alt+tab`），可重复、可按住；会向前台窗口发键，不适合纯后台 |
| | `computer_mouse` | move（可给 `ref`）/ down / up / position |
| 生命周期 | `computer_launch` | 启动应用：`app`（路径 / Windows 目录 / 应用执行别名 / App Paths / PATH / 开始菜单快捷方式 / URI） |
| | `computer_close` | 只关闭本插件启动的窗口（含确认对话框） |
| | `computer_window` | activate / restore / minimize / maximize / move / resize |
| | `computer_clipboard` | read / write / clear；read 只在本轮自己按过 ctrl+c 后放行 |
| | `computer_authorize` | 仅在授权卡无法弹出或已超时时：用户明确说出「我允许」后，启用本次会话 |
| | `computer_done` | 收尾：`summary`、`outcome`（done / blocked / failed）、`reason`、`note` |

ref 属于一个窗口的一次 revision：**整窗**新快照使旧 ref 失效；`root` 子树快照不升 revision，浅扫得到的 ref 在深挖期间仍然有效。批次里的 ref 都来自同一 revision。密码框（`password=true`）永不回显 value：快照、`find_text`、`describe`、动作前后回读与 `verify` 全部跳过值读取。

## 2. 工作方式

**观察优先，像素兜底。** 大窗口先 `depth=4-5` 看骨架，再用 `root=<容器 ref>` 或 `find_text within=<容器 ref>` 只挖那一块——而不是把整个窗口 `maxNodes` 抬高；没有 UIA 的 Canvas/游戏走 `computer_parse` + 像素坐标。`computer_act` 默认后台投递；`pointerMode=auto` 时元素不支持 UIA 动作才落到真实光标点击，`foreground` 模式全部像素投递。

**节点树怎么读。** 每个节点一行：`ref 类型 "名称" 值 状态 [可做动词] 辅助字段 标志`。状态字段：开关是 `{On}`，选中是 `{选中}`，树节点是 `{Expanded}` / `{Collapsed}` / `{LeafNode}`，滑块是 `{40/0-100}`，列表是 `{滚动 0%/35%}`；`[cut]` 表示走到深度上限、这里就是该下钻的 ref。辅助字段（有值才打印）：`help`（工具提示）、`accel`（快捷键）、`access`（访问键）、`status`（ItemStatus）、`loc`（本地化类型）、`focus`（当前键盘焦点）、`password`（密码框，永不打印值）。状态优先从快照缓存读，遇到只回空气的桥接 provider（资源管理器的 shell 项）才补一次实时读，整次快照最多 30 次。

**空树先诊断，不要瞎猜。** `nodeCount=0` 且几乎没访问到节点时，快照会带 `diagnosis` / `diagnosisHint`：Chromium/Electron 宿主（chrome、msedge、Code、Slack、Discord、Notion、Teams、Spotify、Figma、Obsidian 等）提示等加载、开 accessibility 或试 `view:"raw"`；ControlView 空树先试 raw；raw 也空则提示 UIA 拒绝、权限或窗口失效，并给 `computer_parse` OCR 兜底。过滤条件导致零命中时不会误报成空树。

**弹窗跟着窗口一起读。** 同进程的附属弹窗、右键菜单（`#32768`）和下拉框是独立顶层窗口，单看主窗会漏掉“刚点开的那一层”。`includePopups`（默认开）在同一份快照里把它们接进来，节点标 `popup` 并带 `popupHwnd`，`popupCount` 汇总数量；`root=<ref>` 指定子树时不再附带。`computer_find_text` 同样默认搜进来，命中行也标 `popup`。

**提权窗口先说清楚。** 目标进程以管理员/更高完整性级别运行时，UIPI 会拦住普通权限 worker 的读树与输入。快照和窗口清单回 `elevated:true`（行内标 `[elevated/管理员]`），快照说明里直接写“请让用户自己操作，或以同等管理员权限启动宿主”，而不是让模型反复重试后误判成“元素不存在”。

**节点预算。** 单次快照默认 **600** 节点（0.7.0 的 200 已提高），上限 2000；ref 预留同步提高到 2000，避免大快照刚拿到 ref 就被旧快照淘汰。超过 600 时优先 `compact`、`root=<ref>` 下钻或 `maxNodes` 显式提高，不要无脑拉全树。

**系统树是后台地图，不是控件树。** `computer_system_tree` 只回桌面 → 顶层窗口 → 每窗最多几个直接子节点：默认 320 个总节点（上限 600）、每窗 5 个直接子节点（上限 16）、最多 30 个窗口。它不铸 ref、不升 revision、不做全桌面 Subtree；`isForeground` 只读，不调用 `SetForegroundWindow` / `SetFocus` / `SendInput` / 指针 API，所以不会抢焦点或鼠标。被窗口数、每窗子节点数或总节点预算截断时，结果带 `partialReason`，直接说明是哪一道闸生效。要对某个窗口操作，先 `computer_snapshot windowId=<该窗口>`；`computer_windows` 只给扁平窗口清单，需要桌面→窗口→子节点地图时用系统树。

**物化有上限，默认走 walker。** `materialize:"auto"`（默认）对普通快照逐子节点走有界 walker；只有 `maxNodes>=1200` 且 `depth>=15` 的显式大请求才自动用一次性 `GetUpdatedCache(Subtree)`。`bulk` 可手动 opt-in，但它会先把 provider 的整棵子树物化再套 `maxNodes`，超大 Chromium 树会慢且吃内存；`root=<ref>` 子树永远走 walker。结果里的 `materialize` / `materializeRequested` / `materializeFallback` 会说明实际路径，`materializeReason` 给出选择原因（显式 bulk、auto 大请求、auto 未达阈值、子树/非 control 固定 walker、bulk 失败回退）。

**状态补读有预算，耗尽会明说。** 节点状态先读缓存；缓存缺键且节点确实声明了 Toggle / SelectionItem / ExpandCollapse / RangeValue 时，才花一次实时补读，整次快照最多 30 次。预算用完后不再补读，结果带 `stateBudgetExhausted:true`，受影响的节点行标 `state-missing`——这与“控件本来没有状态”是两件事。

**OCR 常驻，高清优先。** `ocr.exe` 以 `--daemon` 常驻，图片走内存 base64 直传（不落临时文件），热调用约 15 ms；小字先按比例放大再识别。守护进程随 worker 收尾一起关掉；自定义 `DSH_OCR_EXE` 的测试替身不实现 `--daemon` 时自动退回一次性调用。

**看图也给 ref。** `computer_capture annotate:true` 把可操作元素的包围盒和编号（e1、e2…）叠到 PNG 上，并在文本里回同一份图例，视觉模型照着编号就能直接调 `computer_act` / `computer_click`，不必自己把像素换算成 ref。

**旧式控件走 LegacyIAccessible。** UIA 模式拿不到时（部分 Win32 / MSAA 桥接控件），worker 用 COM UIA 3.0 的 `LegacyIAccessible` 补一次 DoDefaultAction / Select / SetValue，成功时动作回执标 `uia3-legacy`，说明这次动作走的是兼容通道而不是 UIA 模式。

**显示器清单一并给。** `computer_windows` 和 `computer_system_tree` 回 `screens`：每块屏的物理坐标、工作区、DPI 缩放和主屏标记；窗口带 `screen` 索引，多屏/缩放下不用再猜坐标原点。`computer_capture` 的屏幕范围仍走实测虚拟屏，不硬编码分辨率。

**批次先校验再执行。** `computer_run` 的每一步在 `prepare_batch` 里走同一套定位阶梯（strict → automationId → 归一化名称 → 显式子串），回 `matchedBy/score/degraded`；`lazy:true` 逐步在执行时解析；重复看门狗停死循环。全部通过的纯 UIA 批次（含纯 UIA 的 `lazy:true` 批次）以 `goal` 为名存入配方（`~/.dsh/native-uia/recipes/`，同 `(app, goal)` 自动去重覆盖，保留 50 条，`DSH_NATIVE_UIA_RECIPE_KEEP` 可改）；`computer_replay` 按名回放，支持跨会话自动重绑目标窗口、参数替换、经典/逐段回放及降级定位自动写回。

**一个批次里可以混动作，但只有 lazy。** `lazy:true` 时同批可写 `click / double_click / right_click / hover / type / key / scroll / drag / wait` 与 UIA 动词，按顺序一段一段执行、共用同一套策略检查与"遇错即停"；指针步的 `ref` 在执行那一刻现算中心。这类批次**不存配方**——坐标是执行时的产物，回放会打到别处。非 lazy 批次遇到指针步直接拒绝并提示改 `lazy:true` 或拆开调用，一个键都不碰。

**指针吃 ref，但默认不碰指针。** `computer_click` 的 `ref` + 左键单击默认走 UIA 后台 `Invoke / Toggle / Select / Expand`，不移动鼠标、不抬窗；只有 `background:false` 或右/中/双击/三击才走物理中心点击。`drag / scroll / mouse` 仍是物理路径（`scroll` 的后台替代是 `computer_act` 的 `scroll_*`）。

**应用笔记。** `computer_done` 的 `note` 写进 `~/.dsh/native-uia/notes/<app>.json`，下次对该应用的观察回话里注入（上限、去重、清洗）。

**租约与收尾。** 每次工具调用续租约（默认 300 s，`DSH_NATIVE_UIA_LEASE_MS`）；工具调用静默 120 s 自动收尾（`DSH_NATIVE_UIA_IDLE_MS`）；Esc 随时停止本轮，停止后 1.5 s 内拒绝继续投递。120 s 是给模型思考/读结果留出的宽限，避免胶囊在连续操作中闪灭。

## 3. 策略边界

只有两态：放行 / 硬拒，没有交互式确认。

桌面控制默认关闭，且**按轮操控 + 按对话会话独立授权**。每轮操控首次投递时经宿主 `userQuestions` 弹出一次授权卡，只有明确选择「允许」才武装本轮操控（同一轮内的连续多步不再重复打断）；**本轮完整操控结束**（模型调用 `computer_done`、120 s 静默自动收尾、300 s 租约到期、用户按 `Esc` 或面板点「终止」）或换新对话后，授权自动重置，**新开一轮操控时会再次弹出授权卡**。拒绝、关闭卡片、请求失败，或宿主没有挂载授权卡服务，都保持当前轮关闭——投递类动作在 worker 咽喉点拒绝，观察命令照常。同一轮拒绝后有短暂防连弹冷却（默认 3 s 或同轮内不重复弹窗），当用户稍后再次要求操控桌面时，授权卡会正常重新弹出。宿主无法弹出授权卡时不会自动放行；用户明确说出「我允许」后，模型可调用 `computer_authorize` 启用本轮操控（同样在本轮结束后重置）。这条口头通道只在卡片不可用、或卡片已超时但仍留在输入框时开放；卡片可用或用户刚在卡片拒绝后，不会跳过卡片改走口头授权。超时卡片若之后仍可回答，DSH 会把回答作为新的 `user-question-reply` 消息送入会话，不会回填已结束的 `ask()`；插件不会自动撤销已启用的本轮口头授权，本轮结束、换新对话或重启宿主后重新确认。

- 硬拒类别：`shutdown`（关机/重启/注销及其程序名）、`exit`（退出应用、关窗口、Alt+F4、窗口关闭按钮）、`delete`（删除/清空类）、`loop`（看门狗）、`shell`（命令行与脚本宿主）。拒时回 `[已拦截 <工具>]` + 原因 + 替代建议。
- 键盘硬拒：`win+l`、`alt+f4` 及关机组合键。
- `computer_launch` 拒收 `shutdown / logoff / taskkill / psshutdown / restart / poweroff.exe`，以及解释器族：`cmd / powershell / pwsh / wscript / cscript / mshta / rundll32 / regsvr32 / reg / wsl / bash / wt / conhost / taskmgr / msconfig / mmc`。没有这一条，前面每一张表都能被一行命令行绕过去。
- `computer_close` 只关本插件 `launch` 出来的窗口。
- **这不是沙箱**：拒收靠名字表，可被改名的程序或命令行绕过。
- 只读观察模式：`DSH_NATIVE_UIA_READ_ONLY=1`，所有投递类命令在 worker 咽喉点拒绝，观察命令照常。

## 4. 指示层

屏幕顶部居中一颗 **172×44 DIP** 的胶囊（黑壳 / 石墨银两种氛围光，深黑 / 声波 / 标块 / 反白四种样式）。可见状态两种：`acting`（银白呼吸）常驻，`stopped`（暖红）经丝滑双层淡入淡出过渡后短暂显示（默认 1.2 s）再轻柔淡出收起；`hidden` 整层收起。壳上画银色 DSH 鲸鱼，尾鳍 20° 蒙皮摆尾；壳底缘内侧三层丝状薄云（远床 43 s + 两层反相近丝 19 s / 29 s，可在面板关掉）；**一整圈**边缘光随阶段呼吸（单张按"到最近屏幕边的距离"烘焙的距离场贴图，四边亮度一致、四角不再叠加，切阶段双层交叉淡化不重排视觉树）；`act` 阶段指针跟一圈光晕。

**截屏排除。** Windows 10 2004+ 上，指示层 HWND 默认设置 `WDA_EXCLUDEFROMCAPTURE`：胶囊和屏边氛围光仍然显示在物理屏幕上，但主流 DWM 截屏/录屏（Snipping Tool、OBS、GDI BitBlt、Windows Graphics Capture 等）不会拍到它们。`computer_capture` 会先向指示层确认这一点；确认成功就保持 `acting` 不隐藏，截图里自然没有胶囊；旧系统、RDP 或设置失败才回退到原来的"截图瞬间 `hidden`"路径。详情页的「截屏排除」开关会持久化到 `settings.json`，`DSH_INDICATOR_CAPTURE_EXCLUDE=0` 只改启动默认值。它挡不住用相机拍屏幕，也不是 DRM；开启后手动截屏和录屏同样看不到胶囊。

指示层是独立进程，坏掉只降级为日志，不影响桌面动作。呼吸由 **33 ms 的 `DispatcherTimer`** 驱动，且 `Tick-Pulse` 对不足 33 ms 的重复 tick 直接丢弃——所以**视觉更新上限约 30 Hz**（这是代码里唯一的确定数）。真实合成帧率由分层透明窗和 GPU 决定，代码不承诺、也不统计；诊断时开 `DSH_INDICATOR_RENDER_HOOK=1` 会把 WPF 的 `CompositionTarget.Rendering` 一并接上（实测能把 2560×1600 分层表面顶到 ~55 Hz 合成），`framesRendered` 仍然只数"推过更新的 tick"。

调参（环境变量，物理像素）：`DSH_INDICATOR_RENDER_MS`（33）、`DSH_INDICATOR_PULSE_MS`（2400）、`DSH_INDICATOR_RING_PX`（26）、`DSH_INDICATOR_HALO_PX`（16）、`DSH_INDICATOR_HALO_ON`（1）、`DSH_INDICATOR_PILL_TOP_PX`（24）、`DSH_INDICATOR_IDLE_MS`（120000）、`DSH_INDICATOR_STOPPED_MS`（1200）、`DSH_INDICATOR_PUMP_MS`（250）、`DSH_INDICATOR_RENDER_HOOK`（0）、`DSH_INDICATOR_DPI_AWARE`（1）、`DSH_INDICATOR_CAPTURE_EXCLUDE`（1）。

## 5. 安装与配置

```powershell
# 在本目录
npm run install-plugin   # 把本包注册进 ~/.dsh/profiles/desktop/package.json（bundles + dependencies），留时间戳备份
npm run status           # 查看 bundle / dep / panel 状态
npm run uninstall-plugin
```

运行时选项写在 `~/.dsh/native-uia/settings.json`：`pointerMode`（auto / foreground / background）、`theme`（brand / graphite）、`style`（orb / wave / mark / inverse）、`mist`（true / false）、`captureExclude`（true / false）。插件详情页的「御屏」配置块按 **外观 → 行为 → 启动参数（只读）** 排列：外观顶部是一颗 **1:1 桌面胶囊预览**（同一份鲸鱼矢量、同一套摆尾数学、同一份雾场烘焙，切氛围光/样式/薄云立刻看到效果），下面依次是氛围光、胶囊样式、薄云三个分段开关；行为有「元素动作投递」和「截屏排除」，前者只作用于 `computer_act` 与批次里的元素动作，`computer_click` / `computer_type` 的 ref 路径仍按各自默认；后者控制 WDA 截屏排除。点下去先本地生效（乐观写入）再落盘，服务端拒绝就带着原因回滚；监听 / 只读 / 租约 / 空转只读展示。

本机服务：`http://127.0.0.1:3099`（`/api/state` 全量状态、`/api/summary` 摘要轮询、POST `/api/action` 的 mode / theme / style / mist / capture / kill），只答 JSON。服务只绑定回环地址，并校验 Host/Origin：外部网页读不到窗口标题与日志，端口被占用时插件仍正常激活，只记一条错误日志。

**DSH 插件市场。** 本包内含一份格式 1 的插件索引（`market/index.json` + `market/icon.svg`），发布后即可作为 DSH 的索引源：插件 → 实验性插件 → 打开「自定义插件索引」→ 发现 → 添加索引源，填 `https://cdn.jsdelivr.net/npm/dsh-native-uia@latest/market/index.json`。索引列出 0.6.0 起的版本，安装走 npm。

## 6. 验证与打包

```powershell
npm run check                         # 静态闸门 104 项：解析、策略、契约、外观不变量、配置分组、工具与 worker 能力对齐
npm run verify:config                 # 真机审计详情页五项配置：改值→summary→settings.json，结束自动恢复
npm run test:latch                    # Esc 终止闩锁：只拦停止瞬间那一单，下一条指令照常
node scripts/check-lease.mjs          # 租约 / 空闲自熄 / Esc 停止（不起桌面）
node scripts/smoke.mjs                # worker 启停与 ping
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/regression-worker.ps1   # 定位阶梯（mock 树）
node scripts/regression-tools.mjs     # 工具面回归
node scripts/regression-quality.mjs   # 渲染质量
npm pack                              # → dsh-native-uia-0.8.2.tgz
```

真机脚本（会动桌面）：`verify-live.mjs`、`verify-live-clipboard.mjs`、`verify-live-style.mjs`、`bench-live.mjs`、`verify-locator.mjs`、`verify-capture-scale.mjs`。

## 7. 已知边界

- 指示层视觉更新上限约 30 Hz（33 ms 定时器 + 同 tick 丢弃）；真实合成帧率取决于分层透明窗与机器，代码不承诺。`DSH_INDICATOR_RENDER_HOOK=1` 只用于诊断，会把 WPF 的合成回调接上，不能当成帧率承诺。
- 批次步骤默认只能是 UIA 动词；要混指针/键盘步必须 `lazy:true`（这类批次不存配方）。
- `set_range` 只对真的暴露 RangeValue 的元素生效（滑块、数值调节器）；普通文本框用它回 `pattern_unsupported`，该用 `set_value`。`scroll_to` 同理需要 ScrollItem。桌面多数窗口只有 Pane 带 ScrollItem，列表项要不要带取决于 provider。
- 节点树：虚拟化列表只扫已物化节点；`view:"raw"` 能吐出 ControlView 藏起来的节点，但同一棵树上 raw 的节点数可能是 control 的几倍，预算仍由 `maxNodes` 卡住；桥接 provider（部分 MSAA/Win32 老程序）连实时读都不给状态时，该节点就没有 state。
- 拒收表是名字表，不是沙箱。
- 剪贴板写入会覆盖用户当前剪贴板。

## 8. 变更记录（压缩版，细节见 git）

- **0.8.2**　薄云零截断修复与授权卡按轮请求。指示层：`New-PillFloor` 为三层超宽滚动薄云新增独立 `Canvas` 宿主（`$scrollHost`），彻底消除 WPF `Grid` 自动附加的本地 `LayoutClip` 随 `TranslateTransform.X` 左移导致的右端阶梯截断与周期闪回；同步以 `Canvas.Bottom = -$buoyAmp`（详情页 1:1 预览 `bottom:-0.55px / -0.45px`）锁底防止微浮脱缝，并在静态闸门锁定 `Canvas` 宿主不变量。权限：授权状态机收口为「按轮操控 + 按对话隔离」，每轮完整操控结束（`computer_done`、120 s 静默收尾、300 s 租约到期、`Esc` 或面板终止）自动重置授权，新开一轮操控时重新弹出授权卡；拒绝后调 `computer_done(outcome:'blocked')` 保持同轮防连弹与口头授权锁。权限回归 13→17 项。
- **0.8.1**　自闭环治理、按对话权限隔离、配方与缓存加固及过渡动画精修。权限：授权状态改为按对话会话隔离（显式会话 ID LRU + `WeakMap` + `AsyncLocalStorage` 并发无串扰），换新对话重新确认；同一对话先拒绝、稍后再次请求控制时自动重弹授权卡（同轮与 3 s 冷却防连弹）。配方与缓存：修复 `ref` 批次保存配方（`recipeBy` 200 字前缀 + `fullName`）、`(app, goal)` 自动去重、真实 `ownerWindow` 保留 `appName/title/class`、跨会话自动重绑目标窗口、逐段 `lazy` 配方回放、降级定位自动写回与指针步可选 `verify`；Worker ref 表补齐孤儿 ref 追踪、已关窗口自动清理、四级淘汰硬上限与 PID / `escCache` 封顶。安全与自闭环：封堵无后缀名 Shell / 关机程序启动绕过与修饰键别名/乱序热键绕过；修复指针域门控恒真、`computer_launch` → `computer_window` / `computer_close` 断链与阻塞弹窗回执、结束释放鼠标键补 `allowAnyTarget:true`、`capture_screen` 续租、`lazy` `wait` 继承批次 `windowId`、`busy` 引用计数与设置页防旧轮询回弹。视觉：屏边氛围光双层丝滑交叉淡化与柔淡收起，底缘三层反相呼吸丝状薄云，并同步重绘 5 张 0.8.1 宣传图。静态闸门 102→104，工具回归 31 项，权限回归 13 项，Worker 回归 293 项。
- **0.8.0**　观测面与设置页的大版本。观测：`computer_snapshot` / `computer_find_text` 默认把同窗附属弹窗、右键菜单与下拉框一起读进来（节点标 `popup`，`popupCount` 汇总，`includePopups` 可关）；提权进程回 `elevated` 并给出“请用户自行操作或提权启动”的说明，不再把 UIPI 拦截误判成元素缺失；`computer_capture` 新增 `annotate`（Set-of-Mark 编号框 + 图例），`computer_parse` 新增 `lang` 指定 OCR 语种。动作：后台 ref 点击补上策略判定，`invoke` 关闭类控件不再绕过 guard；UIA 模式缺位时用 COM UIA 3.0 `LegacyIAccessible` 补 DoDefaultAction / Select / SetValue（回执标 `uia3-legacy`）。性能：`ocr.exe --daemon` 常驻、内存 base64 直传、小字自动放大，worker 收尾一并停止。设置页重做：顶部 1:1 胶囊预览（同一份鲸鱼矢量与摆尾数学、同一套雾场烘焙），氛围光 / 胶囊 / 薄云改为分段开关，写入走乐观更新并在拒绝时回滚；边缘光、鲸鱼摆尾与底缘雾场随之重做（距离场单环、冻结包络避免拉伸、C# 烘焙的丝状雾）。整理：删掉一次性测量脚本，Esc 闩锁回归并入 `npm run test:latch`，源码注释只描述当前约束。静态闸门 99→102。
- **0.7.4**　诊断与发布收口。系统树补 `partialReason`（`maxWindows` / `maxNodes` / `childrenPerWindow`），`computer_windows` 明确为扁平窗口清单、`computer_system_tree` 为桌面→窗口→子节点地图；节点树补 `stateBudgetExhausted` 与逐节点 `state-missing`，`materialize` 补 `materializeReason`（显式 bulk、auto 大请求、auto 未达阈值、子树/非 control 固定 walker、bulk 失败回退）。同版收口：截屏排除开关（WDA_EXCLUDEFROMCAPTURE，失败回退隐藏）、静默收尾 20 s→120 s、状态改为纯拉取、本机服务 Origin/Host 校验、面板端口占用不再拖垮激活。静态闸门 97→99。
- **0.7.3**　配置页收口。运行中切换投递时先持久化再刷新胶囊，光晕立即按新模式重绘；详情页按 **外观 → 行为 → 启动参数（只读）** 分组，去掉配置块内重复的「御屏」行；「投递」改名「元素动作投递」，并标注只作用于 `computer_act` 与批次，`computer_click` / `computer_type` 的 ref 默认不变。新增 `verify:config` 实机审计与配置分组闸门，静态闸门 96→97。
- **0.7.2**　恢复桌面→顶层窗口的有界系统树，但作为纯后台只读地图：不抬窗、不抢焦点、不动鼠标、不铸 ref；默认 320 节点 / 上限 600、每窗 5 个子节点；工具 22→23。
- **0.7.1**　后台输入与节点预算：`computer_type` 新增 `ref` 后台 UIA ValuePattern 写入，`computer_click` 的 ref 左键默认走 UIA 后台动作；`computer_snapshot` 默认节点预算 200→600、上限 2000，ref 预留 900→2000。
- **0.7.0**　节点树扩展。`computer_snapshot` 增加 `help` / `accel` / `accessKey` / `itemStatus` / `localizedType` / `focus` / `password` 辅助字段；密码框永不回显 value，快照、`find_text`、`describe`、动作前后回读与 `verify` 全部跳过值读取。`computer_find_text` 增加 `controlType` / `regex` / `caseSensitive`，正则上限 256 字符、单次匹配 250 ms 超时。`computer_windows` 回显示器清单与窗口屏索引。空树时按进程识别 Chromium/Electron 并给 `raw` / OCR 兜底诊断。快照新增 `materialize`（auto / walker / bulk）：默认有界 walker，只有显式大请求才自动一次性物化。
- **0.6.9**　授权文案审查补丁。撤掉 0.6.7 关于“超时卡片后续回答会自动覆盖口头授权”的错误承诺：DSH 会把迟到的卡片回答作为新的 `user-question-reply` 消息送入会话，不会回填已经结束的 `ask()`，插件无法自动撤销已启用的口头授权。运行时授权判定与工具数不变；需要撤销时重启宿主。
- **0.6.8**　口头授权句缩短。固定句从「我允许御屏控制这台电脑」改为「我允许」；只接受精确匹配（忽略空白与标点），不接受其他变体。授权卡返回的任何非空、非「允许」答案都按拒绝处理；`ask()` 同步抛错也归入无卡回退，避免口头通道被绕过或锁死。授权状态机与工具数不变。实时校验中去掉已删除的 `visionRoute` 旧断言，改为检查当前会话计数器。
- **0.6.7**　超时卡片也能口头授权。0.6.6 只在授权卡完全不可用时开放口头通道；卡片因工具调用超时、仍留在输入框而用户看不到时，现在也能用同一固定句启用。0.6.9 复核确认：宿主不会把迟到回答回填给已结束的 `ask()`，因此之后在卡片上回答「拒绝」不会自动撤销口头授权；需要撤销时重启宿主。工具仍 22。
- **0.6.6**　无弹窗时的口头授权。宿主无法弹出授权卡时，用户明确说出「我允许御屏控制这台电脑」后，可调用 `computer_authorize` 启用本次会话；授权卡可用、仍在等待，或用户已拒绝时拒绝。工具 21 → 22。
- **0.6.5**　授权失败关闭桌面控制；README 接入宣传图。宿主未挂载 `userQuestions` 时不再自动武装，保持未授权并拒绝投递；拒绝、关闭卡片、请求失败同样保持关闭（观察不受影响）。README 增加头图与四张机制图，图片源文件在 `promo/`，页面通过 CDN 引用。
- **0.6.4**　市场索引校正。0.6.3 的索引把发布时间写成了未来值，并附了一个实际返回 403 的 npmmirror 镜像；现在 0.6.3 的时间取 npm 真实发布时间，索引地址统一用 jsDelivr 的 `@latest`，不再列不可用的镜像。README 与索引随包发布。
- **0.6.3**　整理与上架。清掉全部“旧实现”式注释（worker 库、`src/`、`client/`、校验脚本），代码只描述当前约束；README 按代码复核（`stopped` 只是短暂显示，不是常驻）；新增 `market/index.json`（格式 1）与图标，npm 包内含索引，把 jsDelivr 上的索引地址加进 DSH 即可在「发现」里安装。闸门 92 → 93。
- **0.6.2**　修“停止后再启动，氛围灯还是红的”。`Hide-Overlay` 只把 phase 改成 `hidden`，不重烤边缘光；`Render-Layout` 又按布局键复用整棵树，所以下一次 `show`（phase=acting）只换了胶囊文字，环形贴图仍是上一次 `stopped` 的红。现在记录环形贴图烘焙时的相位（`ringPhase`），`Show-Overlay` 在 `win.Show()` 之前发现相位与贴图不一致就重烤，启动那一帧不会闪旧色。闸门 91 → 92。
- **0.6.1**　边缘光改成一整圈。原来四条 `E = 4×环厚` 的渐变带各自铺满整条边，四个角互相重叠、alpha 相加，读出来就是"四条叠着、角上更亮"。现在用 `IndRing` 在 C# 里按**到最近屏幕边的距离**烘焙一张距离场贴图（≤1280 px 宽，上采样由 WPF 做），整屏一个 `Image`，四边亮度一致、四角连续；换阶段只重烤这张图，脉冲照旧只写它一个 `Opacity`。删掉 `New-Bar` / `New-GradH` / `New-Fade` / `New-Vignette` 四个只服务旧四条带的函数。闸门 90 → 91。
- **0.6.0**　动作面收口。`computer_act` 新增 `deselect` / `add_to_selection`（多选列表叠加，select 会清空别的选择）、`scroll_to`（ScrollItem.ScrollIntoView）、`set_range`（RangeValue.SetValue，按 Min/Max 夹取）；`$patternTypes` 补 `ScrollItem`，能拿到对象才算真的能滚动到可见。`click / drag / scroll / mouse` 收 `ref`，中心坐标由 `describe` 现算。`computer_run` 的 `lazy:true` 支持同批混指针与键盘步（共用策略检查、遇错即停、不存配方），非 lazy 批次明确拒绝混步。真机：`scroll_to` 在资源管理器 Pane 上 applied=true / 21.7 ms。闸门 88 → 90。
- **0.5.0**　节点树取数扩面。节点带 `state`（toggle / selected / expanded / range / scroll），缓存优先、桥接 provider 补一次实时读（整次快照上限 30 次）；`view` 可选 control / raw / content；`root=<ref>` 只扫子树且不升 revision；`find_text within=<ref>` 把"搜进某个容器"变成真的；`[cut]` 标出深度上限处该下钻的节点；渲染每行带状态。实测资源管理器：state 命中 5/79 → 25/79，raw 比 control 多节点且更快（731 → 523 ms）。闸门 85 → 88。
- **0.4.1**　收口 0.4.0 未提交的部分并清掉旧层残留：删除 `src/confirm.js` 与 worker 的 `Cmd-Confirm`、`confirm` 分类与 `confirmTimeoutMs`（策略只剩放行/硬拒）；`computer_launch` 新增解释器族拒收（`shell` 分类）；删掉无人调用的 `@deepseek-ai/dsh-typert-protocol` 宿主通道（面板一直走回环接口）；去死状态 `visionRoute`/`remoteChannel`、`STYLES.compact`；配方淘汰改按时间戳（原按文件名字典序会删掉较新的配方）；`ACT_VERBS` 不再声称 RangeValue 可 act；README 重写为现在时说明；测试夹具补 `ensureArmed`，确认层用例改为“已武装即投递 / 未武装不过 worker”。
- **0.4.0**　权限正规化：首次投递经宿主 `userQuestions` 请求授权，停止归 Esc。胶囊定稿 172×44 DIP，鲸鱼 20° 摆尾，薄烟密度场（可开关）。`src/tools.js` 拆成 `src/tools/{runtime,format,ocr,recipes}.js` + `defs/{observe,act,pointer,lifecycle}.js`；worker 正文拆进 `worker/lib/01–10`。动作面补齐：点击修饰键 / 三击、鼠标按住、按键重复与按住、滚轮修饰键、区域裁切、滚动到可见、窗口状态、lazy 逐段、窗口等待、卡死检测。应用笔记、剪贴板门。
- **0.3.1**　宿主侧行名改为包名 `dsh-native-uia`，删除 `./desktop` 导出与 `locale/desktop/`（修复详情页面板空白）。
- **0.3.0**　前端收口：删本地控制页 `web/control.html`、`/api/stream`、`/api/screenshot`、`store.screenshot`；服务只答 JSON；面板搬进插件详情页。
- **0.2.0**　首个公开版本：UIA 快照 / 后台投递 / 批次校验 / 配方 / 策略。
