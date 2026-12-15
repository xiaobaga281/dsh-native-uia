# 御屏 · dsh-native-uia

给 DeepSeek Harness（DSH）桌面端提供 **Windows 电脑操控纯增益插件**（当前版本 **0.10.3**），零重复实现、职责边界清晰：

> ⚠️ **与官方操控插件二择一（互斥）**：御屏已内嵌同一份官方 MIT `dsh-cua-windows` 内核，**请勿再同时启用官方 `@deepseek-ai/dsh-cua`（ui-cua）插件**。两者同时启用会重复注册 `computerUse` 操控服务与内核实例，导致插件启用失败或操控行为不确定。单装御屏即可获得官方全部能力与本插件全部增强；若你已在用官方 CUA，请先停用它再启用御屏。

![御屏 · dsh-native-uia — Windows 电脑操控纯增益插件](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/00-hero.png)

### 宣传图：视觉、守卫与指示层

| 看清每一个自绘界面 | 高危必拦，经验常驻 |
|---|---|
| 稀疏 UIA 树自动唤醒 `wgc.exe` + `ocr.exe`，支持 `#1..#N` 真画框 Set-of-Mark。 | `beforeDispatch` 高危确认卡支持自定义意见原文回传，经验自动沉淀为跨会话笔记与 `{{param}}` 配方。 |
| ![视觉增强](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/02-vision.png) | ![守卫与记忆](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/03-guard-memory.png) |

| 172 × 44 的呼吸 | 封面 · 纯增益架构 |
|---|---|
| 顶部鲸鱼胶囊、四边氛围光、6 项独立开关、`WDA_EXCLUDEFROMCAPTURE` 与 40ms `Esc` 急停。 | 基于内置官方 `0.3.0-rc.2` CUA 内核与宿主能力复用的 `v0.10.3` 架构总览。 |
| ![指示层与控制](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/04-indicator.png) | ![封面](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/01-cover.png) |

图片源文件与零依赖渲染脚本位于 `promo/`（运行 `node promo/render_posters.mjs` 即可重新出图）。

## 更新日志

### v0.10.3 · 截屏排除默认关闭，开启前新增确认弹窗

- **默认值**：宿主状态、活动指示层与 PowerShell 指示器统一改为默认关闭截屏排除；只有显式设置 `DSH_INDICATOR_CAPTURE_EXCLUDE=1` 才默认启用，设置页中已保存的显式选择仍然有效。
- **开启前确认**：点击关闭状态的「截屏排除」先弹出确认卡，提示「开启后氛围光和胶囊会短暂消失，随后会自动恢复显示」。取消、按 `Esc` 或点击遮罩都不会启用；点击「确认开启」才写入并生效。关闭时不再弹窗，直接生效。
- **回归保护**：新增 `npm run test:capture`，覆盖默认值、命令透传、弹窗文案、取消路径、确认写入、关闭流程与键盘焦点；原 `test:lease`、`test:guard`、`verify` 全部通过。
- **清理过时描述**：移除配置面板注释中早已不存在的设置数量/旧投递模式说明；修正 `03-guard-memory` 与 `04-indicator` 宣传图里仍写「Esc 持久锁定、需点击恢复操控」的旧文案，改为与现行为一致的 1.5 秒短闩锁自动解除。
- **版本与宣传图**：npm 包与市场索引升级到 **0.10.3**；`promo/` 五张带版本标识的主图更新为 **v0.10.3**，README 当前版本引用与主图链接同步更新。`05-rounds.png` 与 `06-before-after.png` 是保留原始测量数据的历史性能对比图，不属于本次版本标识更新范围。

### v0.10.2 · 修复共享宿主行导致的卸载失败（bundle-in-use）

- 根因：DSH 卸载组合包时会检查仍有活跃条目与御屏声明的行 **id + name 同时相同**。御屏此前用宿主官方行 id 重新声明了 `ui-cua` / `app-cast` / `cua-animations`，而宿主 web-app 自己也提供了这些行，导致 `config.enabled=false` 时仍被误判为“别的配置仍在使用本组合包”，插件管理器拒绝卸载。
- 修复：`cordis.patch.yml` 不再声明或覆盖 `ui-cua`，改由宿主 web-app 提供；`frame-forwarding` / `app-cast` / `cua-animations` 改用御屏自有行 id（`native-uia-frame-forwarding` / `native-uia-app-cast` / `native-uia-cua-animations`）挂载，同时用 `disabled: true` 覆盖关闭宿主同名行，保证同一模块始终只有一个活跃实例。
- 保留功能：御屏自有行仍引用官方模块名，客户端半继续进入 DSH 启动清单，实时预览、右侧栏停靠和点击/窗口动效不丢失；已删除旧的运行时 `frame-forwarding` 临时挂载兜底，避免客户端半缺失。
- 卸载恢复：卸载时御屏行先被禁用，`disabled` 覆盖随 bundle 一并消失，宿主行自动恢复；宿主行 id 与御屏行 id 不同，卸载校验不再误判。
- 宣传图与市场截图版本标识更新为 **v0.10.2**，重新渲染 `promo/` 五张主图；README 图片链接改用 `v0.10.2` 标签。
- 清理旧版运行时 `frame-forwarding` 临时挂载兜底与相关过时注释；`verify` 改为校验共享行的御屏自有 id、宿主行 `disabled` 覆盖与卸载安全性。

### v0.10.1 · 插件市场封面与截图元数据

- 补充市场卡片封面和截图数组，封面使用 `promo/01-cover.png`。
- 宣传图 PNG 随 npm 包发布，渲染脚本和网页源稿保留在仓库。
- README 图片改用 GitHub raw 直链，并补充 `dsh-plugin` 关键词。

### v0.10.0 · OCR 质量闸门、哈希抓帧与多模态图片回传

**速度**
- **等待引擎统一**：`computer_wait` 与 `computer_parse(waitText)` 共用 `src/vision-wait.js`（可中止、超时按剩余预算钳制、每轮重新授权），默认轮询 250/350ms → **150ms**。
- **等待命中 → 紧接 `computer_find` 不再重抓重 OCR**：命中的那一帧写入短 TTL 帧缓存（TTL 1s → 3s），find 直接命中（0ms，5/5 次）。实测 555ms → 0ms。
- **整屏截图常驻 PowerShell 助手**（`screen-capture.ps1 -Daemon`，首次调用才启动、空闲 60s 回收、崩溃自动回退一次性路径）：热抓取 653ms → 121ms。
- **整屏 OCR 默认自适应 upscale**：长边 >1600 的整屏图默认 1x（1932ms → 275ms）；需要最高精度可显式传 `upscale:2`。
- **WGC 原生像素哈希快速路径**：`CAP` 响应带 `hash`，`CAP|…|<expectedHash>` 命中时只回 `{unchanged:true,hash}`、不编码 PNG、不 Base64；新增 `CAPHASH` 只回哈希。未变帧轮询从整张抓图（170–230ms）降到 **57–139ms**（随机器负载浮动）。`computer_wait` 的 `changed`/文字等待已接入。
- **OCR 整屏档 WinRT 解码缩放**：源图长边 ≥2500 时用 WinRT `BitmapTransform`（`Fant`）在解码阶段缩放，省掉「GDI+ 放大 → 再编码 PNG → 再解码」，整屏档 1495ms → 460ms（3.2×），相似度 0.87 → 0.89。

**质量闸门（没有为速度让步）**
- **OCR 窗口档（1440 / 1600 / 1928）默认仍走旧 GDI+ 路径**：WinRT 解码缩放实测窗口档相似度差在 0 ~ −0.05 间波动（native 两次都 −0.03），未稳定达标，不进默认白名单；`DSH_NATIVE_UIA_OCR_SCALE=legacy|winrt|auto` 可强制切换或复测，OCR 输出新增 `scaler` 字段（`winrt`/`gdi`/`none`）。
- **WGC 抓帧默认 `legacy`**：与 0.9.9 **逐字节一致**、OCR 行文本一致率 1.0。单遍编码缩放（`DSH_NATIVE_UIA_WGC_SCALE=winrt`）快 1.3–3×，但换插值会让小字号行文本变化（1600 一致率 0.79、1440 为 0.57），默认关闭。
- 完整的四档准确性数据见 `benchmark/results/ocr-accuracy.json`，WGC 逐字节/像素/OCR 对比见 `benchmark/results/capture-parity.json`。

**多模态**
- `computer_annotate` / `computer_screen`：当当前模型声明支持图片输入（`inputModalities` 含 `image`）时，把本次生成的 PNG 作为 `{type:'image', attachment}` 附在同一条工具结果里（`projectContent` 追加，文本内容不变），一次调用即可看图，不再多一轮 `read_image`。
- `computer_parse` 新增 `includeImage`（默认 false），`waitText` 命中时附的是命中那一帧。
- 宿主没有附件服务、模型不支持图片、图片超限、`saveImage` 失败或结果 `isError` 时自动退回纯文本，不报错；权限仍先经 `authorizeVisionWindow`。

**架构与清理**
- 工具层从 984 行单文件拆为门面 + `src/toolkit/{shared,ocr-tools,screen-tools,memory-tools,prompt}.js`；视觉层从 907 行拆出 `line-daemon.js` / `vision-format.js` / `vision-enrich.js`，`vision-daemon.js` 只做 `VisionDaemon` 编排。旧导出名全部保留。
- 新增 `src/ocr-policy.js`（采集/OCR 策略单一来源：尺寸、upscale 分界、缓存提示、帧播种）与 `VisionDaemon.seedCache()`；工具层不再直接读写 `sparseCache`。
- 删除未使用的导出/函数（`image-return` 的 `forget`/`supportsImages`/`noImageProjection`、`vision-daemon` 的多余 re-export、`ocr-policy` 未用常量），修正过时注释与硬编码路径。
- 新增 `benchmark/`（A/B 与质量闸门脚本及原始数据）与 `docs/0.10.0-ocr-image-architecture-plan.md`（计划与实施结果）。

**测试**
- `verify` 35 → **36 项**（新增多模态图片回传检查）；`regression-guard` 12 节、`check-lease`、`smoke-kernel` 全过。
- 新增 `scripts/image-return.test.mjs`（8 项）与 `scripts/hash-wait.test.mjs`（4 项）。

**升级说明**
- `npm i dsh-native-uia@0.10.0`（或从 GitHub Release 下载 `dsh-native-uia-0.10.0.tgz`）。
- 新增可选环境变量：`DSH_NATIVE_UIA_OCR_SCALE=legacy|winrt|auto`、`DSH_NATIVE_UIA_WGC_SCALE=legacy|winrt|auto`；既有 `DSH_NATIVE_UIA_OCR_CACHE_MS`、`DSH_NATIVE_UIA_VISION_IDLE_MS`、`DSH_NATIVE_UIA_SCREEN_CAPTURE` 行为不变。
- 默认行为相对 0.9.9 的变化只有：等待轮询更快、wait→find 复用缓存、整屏截图走常驻助手、整屏 OCR 默认 1x、等待未变帧只回哈希；窗口 OCR 与 WGC 抓帧的识别结果与 0.9.9 一致。

### v0.9.9
- 系统提示补全 `computer_screen`（参数、`px` 是虚拟屏幕全局坐标、桌面合成画面隐私提示）。
- 整屏截图超时后先 `child.kill()` 并等子进程真正 `close` 再返回（1.5s 兜底），不再残留 PowerShell 或误报成功。

## 性能对比图（0.9.9 → 0.10.0）

两轮优化对比（每轮都以自己的 v0.9.9 基线测量；同机同窗）：

![御屏两轮优化对比：0.9.9 → 第一轮 → 第二轮](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/05-rounds.png)

0.9.9 与 0.10.0 的直接对比（含质量闸门数据）：

![御屏 0.9.9 → 0.10.0 对比](https://raw.githubusercontent.com/xiaobaga281/dsh-native-uia/v0.10.3/promo/06-before-after.png)

图源文件与生成脚本位于 `benchmark/`（`make-round-chart.mjs`、`make-final-chart.mjs`），原始数据在 `benchmark/results/`。

- **内核层（`kernel/`）**：内嵌 MIT 许可的官方 `dsh-computer-use` / `dsh-cua` / `dsh-cua-windows`（`0.3.0-rc.2`，含预编译 `dsh-cua-windows.exe` 与 `zod` 纯 ESM 运行时），并叠加内核级增益：`beforeDispatch` 守卫、`afterDispatch` 稀疏 UIA 树自动融合 OCR、授权卡主观意见透传、应用授权窗口绑定与在途急停。内嵌副本相对上游的本地补丁记录在 `kernel/UPSTREAM.md`，并通过 `engines.dsh = 0.3.0-rc.2` 锁定兼容的宿主版本。
- **宿主复用层（`cordis.patch.yml`）**：直接复用 DSH 宿主内置的 CUA 前端槽位（聊天流折叠动作行、带应用图标专用授权卡、授权轻提示、会话侧栏图标）、`frame-forwarding`（60fps GPU 零拷贝投屏传输层）、`app-cast`（实时投屏与右侧栏停靠）和 `cua-animations`（Direct3D12 逐窗高亮与点击落点波纹），**绝不重复造轮子**。`ui-cua` 由宿主 web-app 提供，御屏不再声明也不覆盖。`frame-forwarding` / `app-cast` / `cua-animations` 由御屏自有行 id 唯一挂载，宿主同名行用 `disabled: true` 覆盖关闭，因此不会产生第二个同模块实例，也不会被 DSH 卸载校验当成“别的配置仍在使用本组合包”；卸载后宿主行自动恢复。
- **纯增益扩展层（`src/` + `worker/bin/`）**：
  - `guard.js`：只读观察模式（`READ_ONLY_MODE`）+ 全局 `Esc`/面板停止（中止在途调用并短暂拦截排队操作 `HALTED_BY_USER`，1.5 秒后自动失效，不设持久锁定）+ 高危操作弹窗确认卡（含自定义意见回传、held modifier 跨请求识别与请求级真实应用身份）；多会话各自保存目标与 turn，避免一个会话结束让另一个会话提前收尾；
  - `vision-daemon.js` + `yuping-tools.js`：常驻 `wgc.exe --daemon`（含 `PrintWindow` 自动降级）+ `ocr.exe --daemon`，当 `getState()` 返回稀疏控件树（`< 5` 行）时**自动附带 WinRT OCR 坐标摘要**（省一轮 LLM 往返），并提供显式 `computer_parse`、`computer_find`（UIA 快照 + 新鲜 OCR 排序定位）、`computer_wait`（文字出现/消失或画面变化，画面未变时跳过 OCR；默认轮询间隔 150ms，命中后把最新一帧写入短缓存，紧接着的 `computer_find` 直接复用不再重抓重 OCR；帧缓存 TTL 默认 3 秒，任何真实操作都会使其失效，可用 `DSH_NATIVE_UIA_OCR_CACHE_MS` 调整）、真画框 `computer_annotate`（Set-of-Mark `#1..#N` 标注 PNG）。这些显式工具都必须携带同一会话 `getApp` 得到的 `appHandle` 与该应用已观察的 `windowId`，沿用官方按应用授权；标注 PNG 只保留最新 24 张。另有 `computer_screen` 整屏/多显示器截图：`monitor=all` 抓所有显示器并集（支持负坐标原点），也可 `primary` 或单屏序号，可选 WinRT OCR 并把文字坐标换算成虚拟屏幕全局像素 `px` 与 0..999 相对坐标 `rel`，`screen-*.png` 只保留最新 12 张；注意它抓的是**当前可见桌面的合成画面**（包含覆盖在上的其它窗口），含敏感内容时需用户知情，按应用窗口取图仍请用 `computer_parse` / `computer_annotate`。整屏截图走常驻 PowerShell 助手（`screen-capture.ps1 -Daemon`：首次 `computer_screen` 才懒启动，空闲 60 秒自动回收，插件激活时不启动任何 PowerShell；助手起不来或中途崩溃会自动回退到原来的「每次一个 `powershell.exe`」一次性路径），首次约 0.6–0.9 秒（PowerShell 冷启动 + 首帧初始化），之后单次抓取约 100–150 毫秒。
  - **多模态图片回传（`image-return.js`）**：上面的工具原先只返回文本路径、要求模型再调一次 `read_image`。现在 `computer_annotate` 与 `computer_screen` 在**当前模型声明支持图片输入**时，会把本次生成的 PNG 作为 image block 附在同一条工具结果里（`projectContent` 追加，文本内容与前缀不变）；`computer_parse` 默认仍只回文本，传 `includeImage:true` 附带窗口截图，`waitText` 命中时附的是命中那一帧。判断走 `attachments.saveImage()` + `llm.resolveModelInfo(provider, model).inputModalities.includes('image')`：宿主没有附件服务、模型不支持图片、图片超限或保存失败时自动退回纯文本，不报错、不影响原有调用方与测试；权限仍先经 `authorizeVisionWindow`。
  - **采集/OCR 策略单一来源（`ocr-policy.js`）**：窗口 `maxDim=1600`、`find`/自动 OCR 对齐的 `maxDim=1440`、自适应 upscale 分界（长边 >1600 降到 1x、否则保持 2x）、短缓存命中提示与帧播种逻辑只在这一处定义；`yuping-tools.js` 与 `vision-enrich.js` 都从它取值，并保留原有导出名。`VisionDaemon.seedCache()` 是工具层写回短缓存的唯一入口。
  - **原生助手提速与质量闸门**：
    - `ocr.exe`：新增 WinRT `BitmapTransform` 解码时缩放（`Fant`）作为**可选**路径，替代原先「GDI+ 放大 → 再编码 PNG → 再解码」。按重复测量的准确性闸门，只有整屏档（源图长边 ≥2500）在 `auto` 下默认启用（两次独立抓图均为 +0.02 相似度、约 3.1–3.3 倍快）；窗口档 1440/1600/1928 的相似度差在 0 ~ −0.05 间波动（native 1928 两次都稳定 −0.03），**默认仍走旧 GDI+ 路径**（`auto` 在窗口档与旧版文本一致）。可用 `DSH_NATIVE_UIA_OCR_SCALE=legacy|winrt|auto` 强制切换或复测；OCR 输出新增 `scaler` 字段（`winrt`/`gdi`/`none`）便于审计。闸门数据见 `benchmark/results/ocr-accuracy.json`。
    - `wgc.exe`：抓帧响应附带原生像素哈希（`hash`），并支持 `CAP|…|<expectedHash>` 与 `CAPHASH`。等待轮询把上一次的哈希随请求发送，画面未变时助手只回 `{unchanged:true,hash}`、**不编码 PNG、不 Base64**（实测未变帧约 30–60ms，对比整张抓图 170–230ms），`changed`/文字等待的每轮成本因此大幅下降；`hash` 同时作为 `computer_wait` 的同帧判断依据（旧助手没有该字段时自动退回 PNG sha1）。另有 `BitmapEncoder.BitmapTransform` 单遍编码缩放作为**可选**路径（`DSH_NATIVE_UIA_WGC_SCALE=winrt`）：抓图快 1.3–3 倍，但换插值（双三次→Fant）会让部分小字号行 OCR 文本变化（1600 行文本一致率 0.79、1440 为 0.57），所以**默认 `legacy` 保持与 0.9.9 逐字节一致、OCR 行文本一致率 1.0**；数据见 `benchmark/results/capture-parity.json`。
  - `notes.js` + `recipes.js`：跨会话每应用经验笔记（`computer_note`，自动回注系统提示）与半自动参数化 `cua_run_code` 配方库（`computer_recipe`），点击详情页 `native-uia` 组件标题即可打开专用管理面板，支持查看/编辑脚本、管理 `{{param}}` / `{{param|json}}` / `{{param|str}}` 参数模板、版本历史/回滚与 JSON 批量导入导出。笔记拒绝疑似密码/令牌/验证码；配方只保留最近 5 个历史版本。详情页两个面板共用 `/api/summary`：默认只返回轻量基础字段（含 `notesCount` / `recipesCount`），笔记与配方正文需 `?include=notes,recipes` 按需拉取，`plugins.bundle.config` 面板（`ConfigPanel`）只用基础字段。
  - `audit.js` + `redaction.js` + `doctor.js`：脱敏操作审计（`audit.jsonl`，文本参数只记录长度）、状态面板最近审计摘要，以及「环境自检」按钮（检查 Windows/WGC/OCR 助手、官方授权服务、在途急停服务和数据目录）。
- **御屏外观与指示层（`client/client.js` + `worker/indicator-server.ps1`）**：设置页 1:1 胶囊预览 + 独立开关（氛围光 / 胶囊 / 薄云 / 截屏排除 / GPU 实时小屏 / 逐窗与点击动效），内置官方「已保存的应用权限」列表（应用图标、始终允许 / 始终拒绝 / 当前会话临时拒绝、「再次询问」撤销；读取失败会显示错误与重试，图标失败不缓存并在下次刷新重试），桌面顶部 172×44 DSH 鲸鱼控制胶囊 + 四边氛围光 + 默认关闭的 `WDA_EXCLUDEFROMCAPTURE` 截屏排除（开启前弹窗提示「开启后氛围光和胶囊会短暂消失」，确认后才启用）+ 40ms 全局 `Esc` 中断本轮操控（不锁定，之后重新发起照常走授权流程）。

## 目录架构（单一职责、零重复）

```text
dsh-native-uia/
├── cordis.patch.yml          # 声明式组装：native-uia + 御屏自有共享行（native-uia-*）；ui-cua 由宿主提供；宿主同名行用 disabled 覆盖关闭
├── locale/                   # 宿主插件清单的中英文标题与描述
├── src/
│   ├── index.js              # 极简组装入口（生命周期、内核挂载、事件桥接、Esc 看门狗）
│   ├── preferences.js        # 统一偏好桥（将御屏设置实时同步到 ui-cua，无重复服务注册）
│   ├── guard.js              # 单一事实来源：OBSERVE_METHODS、只读拦截、Esc 闩锁、高危确认卡
│   ├── application-grants.js # 读取官方 cuaAccess 已保存的应用授权与图标（带短时缓存）
│   ├── vision-daemon.js      # VisionDaemon 编排：常驻 wgc/ocr 调用、短缓存、single-flight、seedCache
│   ├── line-daemon.js        # LineDaemon / ScreenDaemon（常驻助手握手、超时、空闲回收、一次性回退）
│   ├── vision-format.js      # OCR 行解析、格式化为 px/rel、文本匹配评分、区域裁剪
│   ├── vision-enrich.js      # 稀疏 UIA 树的自动 OCR 融合（enrichSparseState）
│   ├── ocr-policy.js         # 采集/OCR 策略单一来源：尺寸、upscale 分界、缓存提示、帧播种
│   ├── image-return.js       # 多模态图片回传：attachments.saveImage + projectContent 追加 image block
│   ├── line-process.js       # CuaWorker/LineDaemon 共用的子进程 JSON 行传输：spawn/分帧/代际守卫
│   ├── vision-wait.js        # 等待引擎：computer_wait 的文字出现/消失与画面变化轮询
│   ├── yuping-tools.js       # 门面：re-export 旧导出名 + 组装 toolkit 下 7 个工具
│   ├── toolkit/
│   │   ├── shared.js         # 工具共享：授权检查、region 解析、截屏保留、文本匹配
│   │   ├── ocr-tools.js      # computer_parse / computer_annotate / computer_find / computer_wait
│   │   ├── screen-tools.js   # computer_screen（整屏/多显示器）
│   │   ├── memory-tools.js   # computer_note / computer_recipe
│   │   └── prompt.js         # computer-use:yuping-enhancements 系统提示段
│   ├── notes.js              # 跨会话应用经验笔记（~/.dsh/native-uia/notes/）
│   ├── recipes.js            # 跨会话可复用配方库（~/.dsh/native-uia/recipes/）
│   ├── slug.js               # notes/recipes 共用的 slug 归一化（是否去 .exe 与截断长度由调用方决定）
│   ├── audit.js              # 本地脱敏操作审计日志（受限 JSONL）
│   ├── redaction.js          # 密码、令牌等敏感文本/键脱敏
│   ├── state.js              # 运行时状态 Store（偏好由 index.js 持久化为 settings.json）
│   ├── session-registry.js   # 会话簿记单一事实来源：目标 / 活跃 turn 与 agent / 当前会话 / UIA 快照缓存（8 窗、64 agent 上限）
│   ├── themes.js             # 氛围光配色与胶囊样式表
│   ├── activity-window.js    # 桌面指示层租约、心跳、平滑滞留与动态重绘
│   ├── dashboard.js          # 127.0.0.1:3099 回环接口（summary/state/action）；来源/令牌校验与端口重试
│   ├── doctor.js             # 无副作用的环境/能力自检
│   └── worker-client.js      # indicator-server.ps1 stdio JSON-RPC 客户端
├── kernel/                   # 内置官方 MIT 0.3.0-rc.2 最小运行时（无冗余死文件）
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
│   ├── check-lease.mjs       # 指示层租约 / 心跳 / settle() / resume() / 配置透传回归
│   ├── smoke-kernel.mjs      # 原生二进制与守护进程冒烟
│   ├── test-real-machine.mjs # 实机全链路验收（真窗 WGC + 内存 OCR + 真画框 SoM + 指示层）
│   ├── image-return.test.mjs # 多模态图片回传行为测试（支持/不支持图片、保存失败、超限、纯文本模型）
│   ├── hash-wait.test.mjs    # 原生哈希快速路径行为测试（expectedHash、unchanged、旧助手回退）
│   └── install.mjs           # 注册/卸载到 DSH profiles
├── market/                   # DSH 插件市场索引
└── promo/                    # 宣传图 PNG 随 npm 包发布；渲染脚本与网页源稿保留在仓库
```

## 验证命令

```powershell
npm run check           # 静态解析、洁净度、peerDependencies、契约与安全校验
npm run test:guard      # 守卫/急停 + OCR 工具授权 + find/wait + 笔记/配方治理 + 守护进程回归
npm run test:lease      # 指示层租约 / 心跳 / settle() / resume() / 独立开关回归
npm run smoke:kernel    # dsh-cua-windows.exe / wgc.exe / ocr.exe / indicator-server.ps1 冒烟
npm run test:live       # 实机全链路测试（真窗 WGC + 内存直传 OCR + 真画框 SoM + Dashboard + 指示层）
node scripts/image-return.test.mjs   # 多模态图片回传行为测试
node scripts/hash-wait.test.mjs      # 原生哈希快速路径与旧助手回退行为测试
node benchmark/ocr-accuracy.mjs      # OCR 准确性/耗时闸门（真实窗口，重复测量；写 benchmark/results/ocr-accuracy.json）
node benchmark/capture-parity.mjs    # WGC 新旧二进制一致性 + 哈希协议 + 可选单遍缩放对比
```
