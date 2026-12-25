# P1 原生可见 ListBox Select：官方 stock 隔离单臂实机对照（2026-12-24）

## 条件
- 用户18:37:17明确批准仅此次官方单臂、该专用合成WF夹具启动；若恰巧退出，官方只能针对它尝试隐式启动。一次 `SelectionItem.Select(alpha)`，不使用系统输入、不截图、不启动第二臂。
- 真实官方 `0.4.0-alpha.1` public cua provider + 空临时 profile；`blockSystemInput=true`、`simulateUserInput=false`；真实公开返回 `systemInput=false`。0 prepare listeners。与18:19 御屏实机采用同一已编译WF夹具相同初态及相同独立nonce机制。
- 夹具 EXE SHA256 `9a1842f790111714c683c61c34d28b1fc2a1b55db0a37ad30594995dc6d7612d`；两组使用严格同官方 native EXE 哈希 `1e93c1433cf047d35d6a9e1a6652e670dbe9f089e4e0e3ffe661b58630a9c9c9`。官方 stock 原生签名包通过正式 `helperPath` 指向临时39文件校验副本；御屏27固定文件中25个共有运行文件字节完全同，manifest/config 语义同。并非修改官方安装。
- 同一原25ms前台/鼠标/输入桌面守卫，40秒上限；前台变化即杀整个自有试验Job，不恢复焦点、不复投。

## 真实事件（北京时间 UTC+8）
| 时间 | 已独立验证的事件 |
|---|---|
| 18:37:50.339–.340 | stock public provider active；prepare observer 数0 |
| 18:37:50.906–51.035 | live列表精确本夹具1/1；真实 Windows capabilities返回；仅正式英语 `Allow for this session` 新许可，getApp 回执成功 |
| 18:37:51.035–51.245 | 精确窗口/完整读树/唯一可见目标；实际 `SelectionItem.Select`、`AddToSelection`、`RemoveFromSelection` 广告 |
| 18:37:51.245–51.449 | 独立试验nonce，初态reset，重新读取当前新快照并再次查目标与动作 |
| 18:37:51.450 | 唯一第11次公开调用 `performAction(SelectionItem.Select)` 开始 |
| 18:37:51.453 | `operation-submit-observed`，目标窗口匹配，`useSystemInput=false`；这里只能证明公开提交阶段，不代表 native dispatch/原子动作完成 |
| 紧接其后 | 守卫观测 `foregroundChanged=true, mouseChanged=false, desktopChanged=false, foregroundCategory=fixture-main`，停止；未恢复焦点 |

实机原生回执：未知，无 `performAction` 返回。独立业务结果：0提交，夹具回执仅ready+本次reset。成功数0；不能把中止当泛化失败率，也不能判定确切原生动作是否实际执行。试验进程已清理：原 Job 的活跃进程归零检查及句柄关闭路径完成（仅守卫错误，不是清理错误）；另核专用WF进程为0。没有第二臂、重试或额外动作。

## 与旧实机对照
- 18:19 御屏同一可见 ListBox（WinForms）官方新会话许可、绑定/完整树与Select广告成功；公开第17次 Select开始后，同样 `foregroundCategory=fixture-main`、鼠标及desktop未变化；业务回执未知且0提交。
- 本次真实stock在无御屏私有视觉宿主工作路径、0 prepare listener、同官方native EXE的条件下也观察到自有fixture前台变化。可排除「仅御屏视觉/prepare差异才会触发该现象」作为必要条件；尚不能区分官方 native/UIA provider/WinForms控件自身/OS路由哪层造成，也不能确认两次因果完全相同。不是后台能力通过。
- 本轮不改生产实现、不关闭守卫、不增加系统输入，也不要求用户继续静置重测。下一步若必须定位确切来源，独立专用 Windows 测试会话（非正在工作的Default桌面）或上游正式问题复现/调查；不能绕开现有公开发现、权限和停机边界。PROJECT/skill 仅当存在已验证的新指导才更新，不能把该诊断写成已支持所有后台Select。

## 证据哈希（仅受控合成数据）
- probe.jsonl: `A8EE8BE26D55493A343DDA92BF5587DC2CC2673F047391A39FB60160C18CBDDF`
- WF.receipt: `913629160893E609090B89ECBB48E0DA2E6A47B26FCAFCEE4BA458D0AA68FAB1`
- experiment.json: `63CE36E537705F77D87A9C9513B196EEF604102ECB7DB4C4F70AE550F5AC9911`
- 本次正式 stock 隔离 preflight 0 desktop/fixture/许可答复，公开注册成功1360ms；最终52/52离线模拟只证流程，独立审核已放行。与实机记录分计。

## 后续通用能力方向（尚未执行，独立新授权）

### P0 优先：证明既有窗口绑定 pointer 路线是否可独立完成同一个受控业务

这不是同一轮 native UNKNOWN 的自动补投，不允许继续使用原窗口、快照、会话、nonce或目标引用。已中止的试验终态保持未知；下一次应全新启动同版本自有夹具、全新临时会话与不同业务nonce，另获明确用户许可，优先专用 Windows 测试会话，不要求用户现在再静置。若不能在真实公开发现与授权下进行，直接保留未证实，不寻找旁路。

复用现有 `src/toolkit/pointer-tools.js:104,135-149,160-168` 的 `computer_mouse create/click/close`，不建新工具；`src/pointers/hub.js:5-13,174-192` 的授权、风险检查、等待官方写入、窗口限定消息路由保持原样。现有 backend `PostMessage` 路线不会主动用系统鼠标输入；目标应用仍可能自行使窗口成为前台，因此仍保留独立25ms守卫，不能仅凭路由宣称绝不抢焦点。

测试步骤：隔离临时profile唯独设 `multiPointer:true`（只创建一个pointer、勿改正式配置）；真实listApps唯一匹配/正式新卡/绑定目标主窗/初始独立receipt；`computer_mouse(create,appHandle,windowId)` 仅创建本会话pointer；建立全新状态和完整树，证唯一可见未选中的目标行、矩形与窗口一致、全部在已知受控无遮挡视口；按物理像素（顶层矩形左上、含标题栏）验证坐标中心并核DPI/几何，无需截图/视觉猜测。若证据歧义或窗口变化，零派发。单次 `computer_mouse(click,pointerId,x,y,left,clickCount:1)`，保留原输入队列和授权检查。目标应用回执必须是本次新nonce仅一次 `commit:<nonce>:alpha`，再用全新快照复核同目标身份/选择值；`posted`仅代表消息投递，绝非业务成功；中止/UNKNOWN不重发，不接 native 备用动作，不升级系统输入。完成或安全中止，清理自有pointer、会话与进程。

测试设计：先1个探索性新夹具。若成功且整个守卫不变，再在专用受控会话做 N=10 独立重复（每次全新nonce、明确隔离初态，一次动作）；若前台再变化或业务未知，不在同一试验重试，记录阶段、类别、回执、清理。首次约5–12s（此前实际公开一次路径约秒级，非承诺；40秒上限）；N=10 才适合估计受控重复成功/失败率，不能外推真实网站/所有应用。若 pointer 经独立证实成功，仅证明该控件可由另一既有合法路线达成；如果也前台变化，则该fixture的后台选择仍未证实，不改原授权策略。

### P1 再扩充跨应用能力：按业务语义比较真实广告的原生 Pattern

在另外受控、无用户数据的专用WinForms/WPF或浏览器合成夹具上，挑最小且真正不同的语义：Checkbox Toggle；单值编辑 Value.SetValue（区分普通值与富文本，需事件/格式证据）；Slider RangeValue.SetValue；无业务外部副作用的 local button Invoke。每项仅使用实际 `listActions` 所广告的原生路线；另测多选列表 AddToSelection/RemoveFromSelection 时必须是多选业务合同，不能把它们冒充现有单选 Select 的替代。先每类1个探测，再根据切实信号挑最多2个类别 N=10；前台变化或未知即终止当前试验，不能通过第二个 Pattern 补投。

每项新会话/新目标、exact snapshot当下身份，核一条独立业务nonce回执及新树内最终状态、未影响非目标控件（富文本额外核保格式）。先记录读/动作广告、公开调用start/submit、native receipt和独立业务结果。区分无派发/不确定/真正回执；前台改变是本试验背景约束未满足，不可自动计作控件动作语义失败，也不是成功。

### P2 只有证据支持后再决定生产改动

不增加顶层工具、二次安全门或固定prompt预算，复用现有 `cua-action-outcome.js`、`dispatch-classification.js`、`scene-fence.js`、`pointer-tools.js`。候选改进只在**初次规划、还未派发**时，依据工具已合法广告、控件语义、实测证据和用户后台约束，引导选择更适合且可证的既有路线；如果无法满足 no-foreground 条件或证据不足，明确标识未证实/需重新规划。任何已经UNKNOWN或有副作用的操作，不能自动换工具重复。新的文档只讲现有能力和证据边界，不能把一次成功固化为针对某应用的硬编码，也不能承诺任何 UIA 原生动作一定后台、或所有用户窗口通用成功。

暂不值得动：修改/重编官方native、禁用官方正常视觉或prepare、改变焦点/激活、安全守卫放宽、强制系统输入及把 `AddToSelection` 等语义不同动作当作同义重试。stock无prepare也出现同现象，继续动动画不是有证据的必要修复。当前仅优先证实已有合法路线和语义范围；没有理由新增接口或盲目扩功能。已核 README/PROJECT 与现有 Computer Use 行为指导涉及授权/物理坐标/读回/UNKNOWN；本轮只需归档真实诊断及后台限制，功能接口不变、不新增SKILL上下文，若文档尚未明确“systemInput=false不保证应用本身不发生前台变化”，在既有相关背景操作指导中一句澄清即可。
