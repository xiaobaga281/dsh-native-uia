# 双专用真实应用授权和验收脚本闭环｜2026-12-24

## 本轮真实分层证据

经用户**单独明确允许本次新的双程序短时会话**并准备好约90秒后，使用同一独立临时 DSH 0.4.0-alpha.1 profile、R5实际御屏提供方，两个不激活置底的专用夹具和独立90秒 job+25ms双布尔守卫。未触控用户日常应用、使用系统输入、抓屏或保存永久授予。

17:46:00.136 +08 provider active/binding:true；01.053 公开 live list=9，WinForms 与 WPF 两个专用 executable ID 都唯一匹配并按返回的 opaque ID 原样选择。首用 Got it 与实际新官方两张应用卡主体、全部四个选项、说明和 scope 均与用户明确的新会话授权相符，分别仅选择本会话允许。两个真实窗口经 public listWindows 绑定，并通过真实 object API 完整新树读取。01.511 WF 的唯一 ComboBox 实际广告 ExpandCollapse.Expand、ExpandCollapse.Collapse；01.827 WPF 同时广告上述两个操作以及 SynchronizedInput.StartListening、SynchronizedInput.Cancel（没有使用后两项）。双应用真实发现/授权/绑定/树/动作公告 **2/2**。

01.831 临时验收脚本自身在从双应用绑定阶段进入实际操作分支前因 JavaScript 同作用域变量命名冲突（ReferenceError Cannot access 'p' before initialization）结束，正常 dispose 独立会话；两夹具都只报告 ready:Default，无一次 native Expand/Select 调用，无业务 commit、无选择成功/失败率分母。非产品失败。25ms守卫没有触发，原前台/指针不受控制，无跨会话权限保留。全部专用进程结束并独立复读0，用户立即解除静置。未自动重开。

真实日志 SHA-256 4de20a6da6bed9ed247dad019b75b9541edf4cf9841631bead34798207f69e76；WF/WPF独立回执均为 ready:Default、同 SHA a85f17484ba2fc35806c97a2cbc64c64a0438281213b26553c9158af2f4f40cd。旧实际运行 probe SHA 178975f5926bca6fefee4bc0457e6f6ce78a97b8570650c18762cf82481ac41b，旧 guardian SHA 7a0672345a8e4419105cbc8e9a9755ef07ea4c957184ffb89b0f6270ffc584c7；保留与新候选区分，不将新脚本测试追溯到真实旧会话。

## 仅隔离临时目录的 preflight；零新增实机

修复遮蔽的局部变量，抽取旧实际分支并以纯内存 stub 重现旧TDZ；修后在**实际当前 public object bridge + 原探针完整 run 源（只添加测试导出）**及纯内存官方协议 stub 逐轮运行，从公开发现、首用/新特定卡、同会话双应用唯一窗口绑定、完整新树、实际广告动作、展开后纯读等待、选择、独立模拟接收器记录、同窗 fresh snapshot/唯一业务标签回读至异常释放。未与真实宿主或用户窗口连接。

- 正例10组双角色、每角色N=10（各半 verified_effect 与 dispatched_unverified 模拟明确回执，两类各20条展开/选择回执），共 **20/20** 模拟独立提交及新树回读，只在两个独立合法匹配均成立后进入真实测试路径。保持两角色、目标窗口和 snapshot 的绑定，不增加 top-level 入口。
- **24/24** 负控/控制：首用卡/应用名/范围/未获同意/永久选项不符、超时、旧缓存许可、目标窗或树身份不符、截断/不可读树、守卫取消、派发异常/unknown/not-dispatched、无实际业务提交、无关误导读值、重复/不广告项、缺失/歧义应用、展开本身异常commit或选择回执unknown即使出现事件等。未派发/已尝试未证实/接收器事件失败/真正完成分开记。34场次=10正例+24负控，所有 case 的 mock agent、approval hook 都释放。
- 新验收脚本要求实际出现新同范围卡，不将缓存授予当本次已同意；双角色读绑定齐备、初态及展开前后独立回执相同才Select。仅复用实际公告原生动作，展开后至多1秒纯只读等待具体目标物化（不重发）、同父控件唯一匹配，Select前另存独立业务回执偏移；必须 Select明确 dispatched且非未知/partial、恰好1个正确模拟事件、唯一新树匹配状态才标成功，不猜浮层身份或系统输入兜底。错误、未完成和 2/2 complete 分离机器状态；launcher核验 summary+dispose+host退出，不把exit0当业务成功。90秒守卫分开记录 foregroundChanged、mouseChanged、desktopChanged 布尔和最后开始的公开方法，增加最后采样，仍任一变化即释放整个 job，不记录用户应用名称、身份或坐标。
- 剩余实机障碍：实际控件行为、用户自然环境、是否展开引起前台变化尚未验证；mock 不是实机。可选增强的专用 C# fixture 只编译候选，未替换原已运行二进制；明确业务状态标签由夹具独立更新，窗口不重叠，能减少后续新树误判。后续如用户要求再测，应先明确新的受控程序路径/范围和当前会话许可，第一次只验证一项实际选择独立回执+新树；未达到不要称实际成功。WPF嵌套露边校正与多窗口业务仍未实机。

最终冻结 preflight 的 SHA256：
- probe-dual-corrected.mjs e9b8c06b1fa57962e597fdc5e7e671bd9ab5bae2b349ef76381c135070e8bfde
- qa-dual-corrected.mjs 26343a353cfeaa4b2baa8ede67811dd3441bbfacd401ea519881e5f1e40f9449
- guardian-dual-corrected.py 8675252cfcf0bcb1f5890d552c264110e7784a03a077761655c6a3fcaf1e4106
- test-full-dual-bridge.mjs eea1a600db76e643b5c58014e3e710a1bcb15bf7c847349111c443375d9855a3
- offline-full-bridge-1798106068649/summary.json b84fa0b6403b8dc6ccafe0f808cd6d52a5f15217938da5cadadb16545b40a950
- candidate Fixture3.cs 8cc31a56a1e4f63896c75939dc64c76e41f845f0342ed6b56e7d0aedf2dce793；候选 WF exe 517351a8072a381714edd54d1da1a37283b1193ba86db64a130ddd6ceee2436b；候选 WPF exe 90b35d70dcf9df523007531f25eae5719fb4986a9e6b1a9edb2ced24b1e31cbb。

V3独立候选启动链仅在 future 明确核准新路径后可用，未执行：qa-dual-v3-candidate.mjs c39e488dba3ad7f8e6ef2983ca50c5ee425e523c3bb98cc15551d109ba375882、guardian-dual-v3-candidate.py 4215560e71c23ee87534658f5c7c472f635fe7aceca43ff64e7cf2712e4e8b8b。其 fixtureDir 与 P0_FIX 为同一候选目录，先校验两个 exe hash，再开启临时测试；候选路径不是本轮实际 returned live ID，仍需官方实时唯一返回和新会话许可，绝不沿用旧授权或猜 ID。

不改正式D盘生产、PROJECT/Computer Use skill、用户环境或官方宿主。最后无需新用户动作。