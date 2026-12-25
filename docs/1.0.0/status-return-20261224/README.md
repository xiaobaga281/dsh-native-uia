# 正常末窗回流与顶部脱壳修复｜1.0.0 候选

用户反馈：操控结束时应用内胶囊直接原地消失、顶部与应用内两枚胶囊同时存在、顶部鲸鱼/DeepSeek Harness 字样过小。此轮仅实施视觉逻辑与实际呈现修复，未修改原生输入、虚拟指针真实派发、授权/权限、场景账本、系统输入或既有鼠标同步；插件仍为1.0.0未发布。

## 根因及修复

- 原生正常清除时先隐藏底壳才通过异步 IPC 发布 returned；ActivityWindow 正常 end 可先到并丢弃其后真实 returned。真实已经可见的底壳（首入未成功、暂停、回退或布局重建）也可能因 JS 未看到 landed、C# 未建立 held 而无法开始返程。
- 正常完成（实装宿主 `session/event turn/end data.reason.kind=completed`）才请求回流；以 native 实际已显示最后实体壳及准确窗口 PID/HWND、实体锚点和 returnRevision 为权威。业务 owner、原有边框/指针与操作状态立即结束。只有中性退休视觉壳在本次实际首物质帧到达前可短暂保留，硬限300ms（之前冷测接近/超过200ms；首帧回执立即 hide-return，不固定等待）。原运行文字/状态亮光不继续伪装运行。
- 首入正常落位、真实可见静态回退、暂停、布局重建均采用对应的当前单壳姿态；真实最后正常末窗不依赖旧 landed 事件存在。旧 worker/owner/epoch、隐藏/变化身份、急停、活跃owner撤销、非正常终止、减动效、新轮或超时不能触发迟到的返航。已正常退场的中性壳不再有业务权限或输入，仅受原300ms视觉上限及精确交接约束。UI Worker 不可用时视觉降级，真实输入不等待。
- 顶部脱壳状态只显示原鲸鱼与 DeepSeek Harness 字样，放大以改善辨认，保留原鲸鱼图形、深黑/乌云反白材质和丝绸 33 站物理、去入2.62s/返程3.13s的批准相位。减少动态时采用静态接续，不伪造运动路径。底部壳和顶部全壳不再因 forcedStatic/renderer 拒绝而错误同时呈现。

## 验收

本轮按真实安装 0.4.0-alpha.1 编译/注册与独立隔离源测试；私有视觉派生助手为 `0.4.0-alpha.1-yuping.3`，官方原生输入与官方安装均不改。静态与真实隔离视觉链、离屏及完整离线回归数值在最终冻结后附下。不是开放日常用户窗口测试，未启动系统输入、访问真实业务数据、截取用户桌面、安装或重启。

私有源、原厂MIT来源、更新差异、22项原锁与11.0.1补丁参见[可复现构建](../../../worker/silk-animator-source/BUILD.md)。本轮 English Computer Use 技能与操作 API 未受视觉修改影响，不增加模型提示：不等待指针视觉与未知结果不重派的原规则保留。

### 最终300ms实际隔离批次与此前200ms边界

- [200ms 原始短批](real-return-batch-200.jsonl)，SHA-256 `d45d29f793644b9cce6ccfe5ee221dff49277c4133cecf21bfaad38bd3dfc318`：普通完成6次、预期负控2次。两次冷态完成→第一物质帧回执205.6/213.9ms、由 native returned→第一回执193.3/203.0ms，200ms过紧；因此仅增加视觉交接硬限而非固定等待，业务持有仍即时清除。
- [最终300ms 实际隔离短批](real-return-batch-300.jsonl)，SHA-256 `cd394b97bac893eb457bbe57101dcac62935ddef69a8257f9bbb00e058d31668`：6/6普通正常返航、2/2预期负控。真实 private desktop 自建、从不激活的目标窗，实际 native/helper、JS relay、Activity、PowerShell WPF 全链；两次冷态完成→first material rendering ack 144.8/190.3ms；4次暖态61.8/106.4/72.0/51.5ms（含反白、双owner最后一窗、完整出航）；原生准确 hide-return 确认从正常结束起52.2–198.3ms，实际完整回流3172.4–3236.6ms。380ms延迟与新窗错 epoch 负控分别不回流及保持真实新窗静态接续。无真实输入、日常 app/grant、截屏，所有自建夹具进程关闭；这些时序是视觉渲染/协议回执，而非物理上屏同帧、真实操作速度或业务成功率。
- 纯视觉物理/WPF 离屏原5432/5432；新的正常/晚到/静态/布局/新owner等 JS 生命周期11/11（旧机制4/10同阶段反例），原有及新增 relay14/14；私有底部生产源链接真实 WPF/协议 fixture87/87（原61已保留），完整运行与源码 pin 复核，原签名11.0.1依赖和20项非EXE私有 runtime 字节不变。主体输入、权限、官方安装不变。
- 顶部实际代码尺寸：脱壳鲸鱼尺度1.18→1.50（约+27.1%），品牌文字10.6→13 DIP（约+22.6%）；原标记几何、深黑/反白材质及去/回物理时序不变。[实际离屏两主题尺寸对照](size-compare.png) 在2× WPF PNG上以 alpha≥128 测量：鲸鱼37×27→47×34像素，品牌187×22→228×27像素；两主题均一致，新整体墨色范围位于画布内、无切边。上述是独立离屏测量，不是所有 DPI 的物理显示像素。

- 最终独审补充：普通 configure 会触发原生 EndInstruction 的空 presence 刷新，该刷新不等于已领取的退休视觉壳消失。旧实现丢失已领取 token、精确首次物质帧后未发 hide-return；最小修复保留已领取且未过期 token，实际新 owner/reset、精确 ACK/原300ms 截止仍生效。进入正式回归前用旧失败、新通过的同一 relay fixture 核验（原生助手、输入、期限均不改）。

- 追加真实 native configure 接力 [real-return-configure.jsonl](real-return-configure.jsonl)，SHA-256 `94278ec68abe293e1a9ca82e63b093f1d383edcdedf31c081d3a1350da3aee48`：normal clear id4→实际 returned→同设置 configure id5→真实原生强制空 presence rev5→WPF return-started→精确 hide-return id6；host completed至 hide 208.1ms、原生精确确认219.6ms，完全在原300ms限内；完整返航3320.7ms，1/1。之前6正常/2负控批次保留为前一已验证阶段，末次修订仅保存原有效token，不重播，不增期限。所有自建进程关闭，仍无用户窗口输入或屏幕截取。

- 最终冻结视觉候选 `dsh-native-uia@1.0.0 npm run check`，真实安装ASAR 0.4.0-alpha.1 SHA a04e4340…2f0b：**82/82通过、0失败、222个 JS/MJS 语法**。完整输出 [verify-after.txt](verify-after.txt) SHA-256 `6cdde150b8df18d2c13562511e0b68d8b7b47146e6db43e4efe79eb6dc0b00f5`。原 native输入、主题/配置、权限及所有历史功能回归均保留；计划发布清单离线 dry-run 353项（新增正式视觉回归脚本；docs不进包，未打包/未发布）。

### 历史单项尺寸微调：操控鲸鱼 1.70 倍

按用户“操控应用时鲸鱼图标再大一点”要求，在已经验收的1.50倍率基础上仅将顶部脱壳鲸鱼提高到1.70（+13.3%）。同一个倍率函数供已存在的持有、去程、正常返程及迟回重组使用，所有原相位起止和物理丝绸路径不变；完整原壳仍1.0倍率、172×44 DIP，品牌仍 DeepSeek Harness / 13 DIP、原坐标和样式，原鲸鱼路径不变。无新设置、工具、真实操作或权限变化。

[实际深黑和反白离屏对照](whale-scale-170-compare.png)（SHA-256 `85f60e6fc0d0d00a8cda688b5c73e81d7785a378ed958b577d1e714a5ee0330b`）：2× WPF alpha≥128量测深黑47×34→52×39物理像素，反白47×34→52×38；100/125/150/200% DPI、双主题、acting/stopped共16组对照中，品牌独立整RGBA、原完整壳与复位完整壳均16/16新旧逐像素一致、无裁切。实际静态鲸鱼墨迹至品牌净距至少14 DIP；WhaleLife三种 gaze 样本60Hz×60s共10,803个实际 Bezier 包络，品牌间距≥12.0005 DIP、壳内纵向裁剪净距≥10.8638 DIP。原始测量：[1.50](whale-scale-150-measure.json)、[1.70](whale-scale-170-measure.json)、[动态包络](whale-scale-170-envelope.json)。各轮真实离屏测量独立保留先前1.18→1.50验收，不改旧图。

专项目标回归5586/5586（原5432保留，追加154项过渡端点、24/30/60Hz采样、尺寸、品牌、原壳恢复等断言）；复核 PROJECT/README/CHANGELOG 加当前尺寸说明，UPSTREAM/英文Computer Use skill/API guidance 不变（用户操作接口与权限不变，不增模型上下文）。这不是本机正常用户窗口上屏验证，无安装、重启、发布。

本次单项尺寸冻结候选另行完整运行真实安装 0.4.0-alpha.1 ASAR 的 npm run check：82/82通过、0失败、222 JS/MJS语法，[独立整轮日志](verify-whale-scale-170.txt) SHA-256 `6cdde150b8df18d2c13562511e0b68d8b7b47146e6db43e4efe79eb6dc0b00f5`。它是新候选的独立完整测试，即使顶层门禁文本与之前相同，也不覆盖早期验收。

### 当前单项尺寸：操控鲸鱼为原始图标的 2.00 倍

遵照后续明确要求“大小为原来的2倍”，仅将已验收的 `TopView.HeldWhaleScale` 从1.70提高至2.00（原始1×的两倍；相对1.70增幅17.65%）。四处既有过渡路径继续共享同一函数；仅修改一个生产常数，13 DIP品牌、原图几何、原完整172×44 DIP壳及左槽、去/返物理曲线与相位、真实输入和权限全部不改。

[实际双主题 WPF 离屏对照](whale-scale-200-compare.png) SHA-256 `c68533256d5d4345b61d3933b8a3347e133f00b048554314e92fc7acd77e41bc`：在200% DPI上按alpha≥128测量，深黑鲸鱼52×39→62×46像素，反白52×38→62×46像素；100/125/150/200% DPI、两主题、两态16组中，品牌、原完整壳、复位壳各16/16新旧整RGBA逐像素相同，实际静态鲸鱼至品牌最小墨迹净距12.5 DIP。WhaleLife 60Hz×60秒×三 gaze 位置共10,803个实际Bezier包络，最小品牌布局盒净距10.23595 DIP、上下壳裁切净距9.07507 DIP。无碰撞或裁切。[已验收1.70历史测量](whale-scale-170-measure.json)、[本轮2.00测量](whale-scale-200-measure.json)、[新旧墨迹及原壳一致性](whale-scale-200-ink-bounds.json)、[本轮动态包络](whale-scale-200-envelope.json)。

复用既有5586项视觉专项（含尺寸过渡、24/30/60Hz、品牌、原壳恢复），仅同步7处倍率期望，5586/5586通过。PROJECT、README、CHANGELOG已对齐当前2.00倍率；UPSTREAM、英文Computer Use skill及API guidance无须改变，操作语义和模型上下文不变。此轮为真实WPF控件离屏与宿主回归，不声称在用户日常操控窗口物理上屏；不涉及安装、重启或发布。

本轮候选另行执行真实安装 0.4.0-alpha.1 ASAR 的 npm run check：82/82、0失败、222个 JS/MJS 语法；[本轮独立完整日志](verify-whale-scale-200.txt) SHA-256 `6cdde150b8df18d2c13562511e0b68d8b7b47146e6db43e4efe79eb6dc0b00f5`。旧尺寸的独立日志保留为历史。
