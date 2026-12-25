# 通用能力续轮：选择、露边项与浮层｜2026-12-24

本地候选 1.0.0，实际 DSH 0.4.0-alpha.1。仅增加已有 opt-in 自适应列表的原生露边项一次校正；既有选择控件与同应用浮层只扩展已有路径的验收。新功能不引入顶级工具或新的权限。

## P0 真实公开发现与授权边界

初轮（历史）见[P0 实机分层证据](P0-evidence-redacted.md)。两专用程序在非活动隔离桌面 ready 但公开列表仍0匹配。另经用户允许的活动桌面不激活专用受控夹具，WinForms、WPF 2/2 唯一公开发现，各原样使用返回 opaque live ID 到达官方首次使用说明；这不是应用级授权。后续因检测到自然鼠标/前台变化，按约停止并清理。正式授权0、读树0、真实输入/业务尝试0，不是0/N失败率。没有触碰用户业务应用、使用原始HWND或系统输入替代授权、代用户授权或再次开启真实测试。

**前次续验（2026-12-24 17:40–17:42）**：[正式应用授权与完整树续验证据](P0-evidence-session-redacted.md)。首张实际应用授权卡未在40秒期限内落定，原会话销毁、0授权，迟答不沿用。用户另行批准的新 WinForms 专用会话精确匹配官方卡并允许本会话，唯一合法窗口绑定及真实完整树读取1/1；原生 ComboBox 公告 ExpandCollapse.Expand/Collapse。展开回执获得前守卫检测到前台或物理鼠标变化，立即按约中止、不重发；未分别记录是哪一种变化，不能推断是否由展开导致。无 SelectionItem.Select 派发证据、独立业务提交0，不存在真实业务成功率可用分母。WPF仍未授权。临时会话许可和专用程序全部清理，不继续操作电脑。此前0授权记录只代表初轮，并未被抹除。

**前次双专用续验（2026-12-24 17:46）**：[正式双应用绑定与临时验收脚本证据](P0-dual-session-preflight-redacted.md)。同一新隔离会话经用户明确许可，WinForms 与 WPF 均取得官方本会话允许、唯一合法 public listWindows 绑定、真实新树及实际原生 Expand/Collapse 等广告2/2；临时验收脚本在进入操作分支前因 JavaScript TDZ（变量初始化前引用）结束，0原生展开或选择派发、0独立业务提交。守卫没有触发、临时会话许可及专用进程全部清理。这是测试器失败，不是已证产品业务失败，也不存在实机成功率分母。修复后的真实桥接源码+纯内存预演20/20正例、24/24负控，独立审核守卫15/15、launcher12/12、hash/scope4/4及AST 0问题，均为离线证据。[独立预演附录](P0-dual-session-independent-preflight.md)。当时 V3 尚未启动。

**前次实际 V3（2026-12-24 17:57）**：[V3 双程序前台变化中止证据](P0-V3-foreground-guard-redacted.md)。此轮用户另行明确批准两条新候选路径及新会话，正式本会话许可、唯一窗口绑定、完整真实树和原生动作公告2/2。通过旧TDZ位置，真实 WF ExpandCollapse.Expand 开始于17:57:45.522（公开调用第14项），随后25ms守卫记录 foregroundChanged=true、mouseChanged=false、desktopChanged=false 并立刻按约停止，未得到展开原生回执（结果未知），未派发后续 Select 和 WPF 业务写。两独立业务记录均仅 ready、提交0，全部专用进程退出。布尔采样不区分前台变化的类别或原因，时间相邻不证明是展开或产品导致；不把未知原生结果算成功/失败，也不重发。当前不再开展实机测试、无跨会话许可。

**V3 停止后的只读核对。** [本机 WinForms 框架 IL 与 QA 守卫附录](P0-V3-winforms-readonly-analysis.md)。独立审计核对实际 D 随包原生 helper 与本机官方 0.4.0-alpha.1 原件完全同字节（SHA-256 1e93c1433cf047d35d6a9e1a6652e670dbe9f089e4e0e3ffe661b58630a9c9c9），原生 Expand delegate 直接调用 UIA Expand；本机 WinForms managed Expand 经 DroppedDown 发送 CB_SHOWDROPDOWN，本条方法链无显式 SetFocus/SendInput，但系统控件的弹层显示不保证前台不变，且未证明 V3 实际选的是该 managed provider。视觉助手使用 NOACTIVATE 是源码设计依据，不是实际运行中从未激活的证明。V3 只有公开调用开始、前台变化守卫停止的时间序列，没有原生完成回执或变化后前台类别；不能归因给产品、原生 helper、控件或用户。控制和守卫均不变。

当时建议后续如用户另行批准，先用初态可见并实际公告 SelectionItem.Select 的专用内联 ListBox 完成一次选择、独立业务事件和同窗新树的双确认，不先 Expand，守卫条件完全保留。若需定位 ComboBox 展开引起的前台变化，另行获授权，在无用户工作窗的正式支持专用环境（或已获明确许可的专用前台窗口）分别运行官方原路径与御屏路径的独立对照；停止点仅记录新前台属于测试夹具/测试宿主/其他或未知这类类别、现有三个布尔与动作阶段，不记录无关应用、句柄或坐标，不以时间相邻认作因果。不把 ListBox 的结果冒称 ComboBox 完整实机通过。

**后续实际内联 ListBox（2026-12-24 18:19）**：[离线准备和独立验证](P1-list-preflight-redacted.md)为实际公开桥接+纯内存受控模拟正例20/20、38/38控制与负控、guard22及独审相关启动/哈希/夹具运行前断言，不能当真实业务成功。用户随后单独批准两新专用程序的短时会话，实际公开发现及本会话许可、唯一合法窗口绑定、完整真实树与唯一可见 Select 广告2/2。WF1初态 reset 完成；18:19:29.011 第17个公开调用开始 performAction(SelectionItem.Select)，未用 Expand、Scroll、坐标点击或系统输入，守卫马上记录 foregroundChanged=true、mouseChanged=false、desktopChanged=false、foregroundCategory=fixture-main（本次测试自有主窗，不记录具体WF/WPF角色，不能归因）并按约停止。没有原生确认回执或确认派发证据，WF记录仅ready+reset、WPF仅ready，无独立业务commit、未开始后续轮次，全部专用进程清理为0。该现象不只在下拉展开路径观察到，但时间邻近不证明产品导致，也不把结果未知认作真实失败或成功。[实际ListBox原始脱敏报告](P1-list-real-foreground-guard-redacted.md)。

**后续官方 stock 单臂对照（2026-12-24 18:37）**：[实际官方报告](P1-select-stock-real-foreground-guard-redacted.md)。另经用户明确许可，以同一已编译 WF 内联夹具新会话、同源 native helper，禁系统输入、0 prepare observers，正式许可/绑定/完整新树及唯一可见 Select 广告1/1。18:37:51.450 第11个公开 Select 开始，51.453仅观察到公开提交阶段（对应窗口、useSystemInput=false），随后原守卫记录同类 foregroundChanged=true、mouseChanged=false、desktopChanged=false、category=fixture-main 并立即停。独立回执仅ready/reset（无业务提交），未取得 native 完成结果/回执，不重发，全部专用进程清理；0确认业务提交，结果 UNKNOWN。御屏18:19另一次相同类型实机亦是 UNKNOWN。stock 对照排除“只在御屏视觉/prepare 路径观察到该现象”的说法，不是全因素配对运行因果或真实成功率证明。

**机制层根因与证据等级。** [最终根因报告](P1-select-autofocus-root-cause-final-redacted.md) · [独立实际二进制静态复证](P1-rootcause-native-autofocus-independent-20261224.md)。官方与御屏共用实际同字节原生 helper；本机 Framework 旧托管 `SelectionItemPattern.Select` 进入 UIAutomationCore.dll 7.2.26100.9949 的 `SelectionItemPattern_Select` RVA19D7D0→19BB8C（r8d=1）→19B4B8，并在19B51F先调用19B568(node,1)，此函数与同文件公开 `UiaSetFocus` export 19FE60 的19FED1调用完全相同，之后才真正向 provider COM Select。Expand、Invoke、Value 等该机旧导出也存在前置焦点步骤；ScrollItem.ScrollIntoView 前置标志为0，不等于所有实际 provider 永不改变焦点。微软 AutoSetFocus 正式客户端合同与这一机制相符。`systemInput=false` 仅限制显式系统输入路由；UIA动作仍可能改变前台，即使未移动系统指针。静态机制与两真实试验相符，但历史仅有公开调用/提交开始、守卫停止，无运行调用栈、原生回执或具体provider，不能断言该步骤当时实际执行或由谁成功切换焦点/完成选择。不能将未知动作重派或宣称已修复。

[私有自有节点三轮只读ProviderDescription](ProviderDescription-readonly-evidence.md)分别观察 COM-first unmanaged MSAA Proxy、.NET-first 默认客户端路径及同 managed node wrapper/COM-after 的 CLR unidentified；不同客户端实际代理路由不可混同，不能据此认定历史 helper 的具体 provider。三轮只读，无Select/Focus/输入，全部退出，非真实业务成功。

**最终路线（2026-12-25）**：只维持官方原生内核加现有通用增益层。独立 COM/无焦点私有运行方案已经关闭清理，不再重启其开发与签名流程。已有正式授权的首次派发、真实同窗业务读回可继续验证，不重复旧 UNKNOWN，不自动切换系统输入。旧前台变化事实与原因的证据等级不变。

**独立实验的历史事实（已退役，不是产品能力）**：原 2026-12-24 自建 WinForms/WPF 夹具的客户端自动聚焦关闭测试中，WinForms ListBox Beta 选择成功、前台未变；WinForms CheckBox Toggle 与 WPF ListBox Select 都成功更新业务值但前台改变；WPF ComboBox Expand 在某些原始条件下也观察到置前。说明不同 provider 可能自行聚焦，不能保证通用后台成功。旧未签名实验助手 163,328 B，SHA-256 `15421040f532dd03fadf191c822f2b73172a74a0329c89c728c88c2ca78284bb`，当时双模式离线门禁 85/85；并非当前发布或实机结论。现已删除其二进制、清单、JS/C# 源码、构建/测试及可复活指南，不再作为任何发布/执行候选，仅保存这些历史证据。

本次根因补记是否影响操作契约：不改变任何产品执行路径或授权；Computer Use skill 仅将原背景偏好句等长纠正为 UIA 在禁系统输入仍可能聚焦、检查 foregroundChanged 和独立回读，8885→8884 UTF-8字节。上下文预算专项 PASS、112 条工具/参数描述仍为5139字节。旧独立结果判定测试的 R5 文案逐字断言在本轮及此前原备份均失配；仅更新该断言为同窗指针子句内 normalized:false、physical pixels、禁止系统 fallback 三项严格断言并附反例，原独立脚本通过。没有生产提示/API改动。正式 D 完整离线门禁再次82/82，[实际本轮日志](rootcause-docs-check.txt)。

## P1 唯一新增能力：自适应纵向露边项一次原生校正

保留默认、显式整数滚动以及原有绑定的显式 pointer 滚动。仅 autoDown/autoUp 选择路径下，目标纵向露边、方向一致、实际容器及目标完整唯一（全已观测树内同集合同名包括隐藏），并经历至少220ms的既有稳定性核验与原观察预算仍合法，才查询现有 listActions。必须实际广告 ScrollItem.ScrollIntoView 才走原 performAction。当前观察内部身份和原生 snapshot ID 成对复核；同名容器、旧观察或无完整证据时拒绝。不再自动尝试额外指针fallback，不自动选中/点击。校正后必须从至少两个独立新树复核真实稳定祖先、容器以及目标中心；结果交付仍检查该观察未被其他读替换，任何不确定性不重派发。

## P1 下拉与 P2 浮层：已有路线的合成回执验收

选择测试2种树型各10次模拟独立业务值提交（只派发一次；非目标无修改），同名歧义、仅高亮未提交和未知结果均拒绝计作成功。ComboBox 不加入批量文本写入。浮层测试复用现有 owner/目标窗口绑定与独立回读，重复标签、同名新句柄拒绝旧身份，不增加 API，也不从合成接收器外推真实业务成功率。

## 集成与分层验证

在最新真实视觉与市场来源上隔离合并。只修改目标虚拟列表实现、bridge私有观察辅助、必要的 skill/guidance，加两个测试并扩展原 popup 验收；原生二进制、系统输入边界、官方权限、其他业务路径以及全部视觉均不变。已按现有 verify 的同一虚拟列表/Rich edit runner增加两套脚本，保持其60秒执行预算与全部旧断言。原保护规则和产品预算保持；实际冻结文件、测试数、时间和完整D盘验收见后续记录。

- R5 冻结独立复验：原虚拟列表54/54、新露边55/55、下拉选择26/26（Node 三脚本并行38.75s）；原浮层扩充至29/29。R5前序隔离验收另一次并行38.86s。每类样本是实际公开桥＋合成接收器，不是实机页面成功率。
- 露边新55包含向下/向上各10次唯一 native 一次校正并0点击；native未广告另10次有现有 pointer 仍正确 partial、0派发；25项正负控（固定参数/预算/反向/重复/截断/未知/目标与容器重建/隐藏同名、同 snapshot ID 不同内部 token、最终交付前已接受观察被替换等）。最后两类实际合成并发反例在早期隔离候选发现并补强。无额外指针 fallback。
- 既有露边项原始对照：合成1px露边6读/0滚/0点，约1261ms partial；另居中及一次已有滚动到位对照，仅说明路径。不得据此宣称真实延迟或业务成功率改善。
- Computer Use skill全文件8932→8885 UTF-8字节，guidance18231→18223，合计减少55字节；没有新增顶级工具、上下文膨胀或模型价格结论。两者只补真实操作契约与保守失败口径。
- 最终隔离审查与冻结 R5 完整明细见[已核验原报告](r5-frozen-review.md)。其中候选制作时市场版本文字仅为历史上下文；实际整合以当时 D 盘市场0.10.9及现有来源为准，不改市场或擅自发布。

- 实际 D 盘整合及独立宿主门禁 **82/82，0失败**（包含旧54、新55、选择26与浮层29，新增脚本已纳入现有同组 Node --test，60秒测试执行预算不改）。[完整真实门禁日志](verify-after.txt)。本次未再次开启真实受控窗口测试，未重启、安装或发布。
