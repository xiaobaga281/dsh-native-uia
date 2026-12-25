# P1后台选择前台变化：根因链独立静态复证（2026-12-24）

## 结论与证据强度

**确认了本机 Windows UI Automation 旧托管客户端实际使用的系统 API 存在动作执行前的自动焦点步骤。** 它不受 DSH “禁止系统鼠标/键盘输入”一项设置覆盖，也不是御屏视觉层独有。正常进入原生 `SelectionItemPattern_Select` 后、真正向 UIA provider 调用 SelectionItem.Select 之前，会先走与公开 `UiaSetFocus` 共用的焦点函数。此前受控原版、御屏两次出现目标主窗转前台的现象，以及更早 ComboBox Expand 的前台变化，均与这条共同机制高度吻合。

这是确实存在于本机运行时二进制的调用机制，不是根据页面表现或代理名称猜测。历史实机日志在公开调用/提交阶段后被守卫终止，未留下进入原生 Select 或焦点调用的运行回执、返回结果、业务提交，**所以不冒称捕获历史真实调用栈或断言实际由哪个 provider/OS 线程成功改变前台**。静态证据表明正常进入该特定 export 的焦点前置，并非所有 UIA 操作或所有控件都必然成功激活。

## 实际实机与只读诊断（分计）
- 18:19:29.011 御屏公开 #17 Select 开始，守卫记录 `foregroundChanged=true mouseChanged=false desktopChanged=false foregroundCategory=fixture-main`，未返原生结果、0 commit。probe SHA256 `27FA9D504F9B0988C69CD74C0629EEA66095BC347077CF991F21717EE9788741`。
- 18:37:51.450 官方 stock 公开 #11 Select 开始，.453 operation-submit 为 stage-only、exact window=true、useSystemInput=false，0 prepare listeners；随后同类 fixture-main 前台变动，鼠标/输入桌面没有变动，守卫关闭 Job。无 Select receipt，WF 只有 ready+reset，0 commit。probe SHA256 `A8EE8BE26D55493A343DDA92BF5587DC2CC2673F047391A39FB60160C18CBDDF`，receipt `913629160893E609090B89ECBB48E0DA2E6A47B26FCAFCEE4BA458D0AA68FAB1`，experiment `63CE36E537705F77D87A9C9513B196EEF604102ECB7DB4C4F70AE550F5AC9911`。
- 18:19 和 18:37 每个实验均遵守自己的授权、单次动作与原前台保护。17:57:45.522 的 WF ComboBox Expand 试验也曾被同前台守卫中止（当时尚无类别字段）；不同控件和不同动作不得合并成成功率。
- 自有合成窗只读 ProviderDescription 的 COM-first 诊断显示 Microsoft: MSAA Proxy (unmanaged:uiautomationcore.dll)。另 .NET-first / COM-after-managed 同节点只读已显示 Unidentified Provider (unmanaged:clr.dll)，托管客户端默认回调真实加载、同节点 runtime identity 非空并能配对。两种客户端实际代理路由不应互相冒充。所有只读诊断未执行 Select，不能当业务成功或历史属性回溯。
- 既有 guardian 先停 Job 再按缓存精确自有 PID+HWND 分类；单 WF 原版诊断的 fixture-main 确实是本次自有主窗。无 mouse movement 不等价于能证明系统内部没有发起键盘焦点或代理输入。

## 受审二进制（SHA256）
- 官方 Windows helper / 御屏 payload 共用 `1E93C1433CF047D35D6A9E1A6652E670DBE9F089E4E0E3FFE661B58630A9C9C9`；独立包检查共同运行载荷相符。PEReader 实际扫描 4566 个有 IL 的方法体。
- 本机 Framework UIAutomationClient.dll 4.8.10008.0 `1B773AB910B09AC7887B7EE1264731CEFE76D6255CE958E96FCF681380FB6C2D`。
- UIAutomationClientsideProviders.dll 4.8.10008.0 `FC2C41468796B3DB3611347A31F4878D2165B3C5B64507D2BBC037E504CC53FC`。
- UIAutomationCore.dll 7.2.26100.9949 `700B3A777365185A749B962F91B6FC5B0A7A81161980C39D5A9C71A8384FDB98`。以下 RVA 只适用于该文件版本，静态读取 PE import/export、异常表、指令和字符串，未执行系统模块里的动作。
- oleacc.dll 7.2.26100.9818 `3DFB1C9AFB4447826995D9E9522BD6D6848E424EFFCDE76378823167389F59F8`，其 import 中有 SetForegroundWindow；存在导入不代表本次调用过它。

## 共同调用链：公开路由、托管 UIA、原生焦点预处理

1. 官方和御屏 JavaScript `performAction` schema 都不接收 `useSystemInput`。后台参数省略，SystemInputControl.resolve(false) 无显式 approve/activate；stock prepareObservers=0；御屏额外授权、scene、wire 等检查不是实际额外系统点击。公开 submit 日志不等于 wire 或 provider 已完成。
2. helper IL：ResolveInteractive (0x060001CC，state MoveNext 0x06000BB6) → closure 0x06000B7C → Selected (0x060001C3) / Accessibility.Element (0x06000125，geometry/identity/snapshot/element 验证) → AccessibilityActions.ResolvePerform (0x0600012A) → PatternActions.Resolve (0x060003B2)、AccessibilityActions.Pattern (0x06000128)、TryGetCurrentPattern (0x06000ABF 调用)，随后 MTA act closure (0x060011D2、0x06000B7E) 与 ResolvePerform Action (0x06000AC3、0x06000AC4) 执行 SelectionItemPattern.Select delegate `0x06000CD0`。
3. helper 内直接 SetForegroundWindow/ShowWindowAsync/AttachThreadInput/SetFocus 的调用只发现独立 Windows.Activate、Windows.Show 以及独立键鼠方法。它们不在上述 performAction 的显式调用链。此结论不排除动态 UIA/COM/provider 系统内部行为。
4. 本机 UIAutomationClient.dll 中 `SelectionItemPattern.Select` token 0x060000D4 → `UiaCoreApi.SelectionItemPattern_Select` token 0x060001A2 → Raw PInvoke 0x060001EE，精确 entrypoint `SelectionItemPattern_Select` in UIAutomationCore.dll。

### 同一系统焦点函数的直接证据（RVA）
```
SelectionItemPattern_Select @ 19D7D0
  19D7FB call 19BB8C
  19D826 call 19C69C    ; 真正调用 ISelectionItemProvider.Select（虚表 +0x18）

19BB8C:
  19BBA8 mov edx, 0x271A ; SelectionItem Pattern ID 10010
  19BBAD mov r8d, 1
  19BBB3 call 19B4B8

19B4B8:
  19B4D7 call 19B540   ; 验证 opaque pattern handle
  19B504 cmp [rbx+0x10], r9d
  19B511 test r8d, r8d
  19B514 je 19B524
  19B516 mov rcx, [rbx+0x18]
  19B51A mov edx, 1
  19B51F call 19B568   ; 焦点前置
  19B524 ...           ; 返回 provider 接口

正式系统 export UiaSetFocus @ 19FE60:
  19FEC7 mov rcx, [rsp+0x58]
  19FECC mov edx, 1
  19FED1 call 19B568   ; 与上完全相同的系统焦点函数

19B568:
  19B586 mov rax, [rcx]
  19B589 mov rbx, [rax+0x58]
  ...
  19B5B6 call 2DA010   ; 经间接调用实际 node 对象的前置焦点方法
```

这里不是把任意 COM slot 猜为 SetFocus：以正式公开命名 `UiaSetFocus` export 与 legacy pattern export **汇合到同一 RVA19B568、同参数值1** 的指令为锚。Node 具体动态 provider 行为仍由运行时决定。

### 其他动作对照（同一 DLL）
| Legacy export | 传入19B4B8的前置标志 |
|---|---|
| SelectionItem.Select/AddToSelection/RemoveFromSelection | 1（19BB8C） |
| ExpandCollapse.Expand | 1（19CB80→19B914，10005） |
| Invoke.Invoke | 1（19CDB0，10000） |
| Value.SetValue | 1（19FF60，10002） |
| Toggle.Toggle | 1（19F470，10015） |
| ScrollItem.ScrollIntoView | **0**（19D4F0，10017；19D518 xor r8d,r8d） |

因此不是任意 UIA 操作都会同样先尝试焦点，也不要因为 ScrollItem 默认前置为0便保证任何控件/provider 没有副作用。

时间证据进一步支持：stock #10 listActions 在51.449返回，#11在.450发起Select。helper AccessibilityActions.Actions 0x06000129 调用 managed AutomationElement.GetSupportedPatterns 0x0600003B；该方法遍历 pattern schema 且每项真正调用 TryGetCurrentPattern 0x06000032，SelectionItem若成功获取才广告；#11也通过这个取pattern方法。#10同身份/同快照已完成元素与pattern查询而未见守卫触发；新增的动作前焦点机制是更有解释力的明显区别。仍不是对#11原生阶段的实时观察。

## 具体 provider 分支：不把不同实现混为一谈
- **托管 MSAA**：本机 UIAutomationClientsideProviders.dll `MsaaNativeProvider.ISelectionItemProvider.Select` 0x060001F9先调用 `Misc.SetFocus` 0x060001C0（有SetForegroundWindow，且失败时有额外系统输入路径），然后 `Accessible.SelectTakeFocusTakeSelection`0x060000DD 固定 flags=3（TAKEFOCUS|TAKESELECTION），再调用 `IAccessible.accSelect`0x060000E9。该托管分支 本身也可能主动改变焦点，但不能将它冒称旧试验实际命中。
- **托管普通 WindowsListBox**：0x06000853→0x06000862，独立非Combo单选执行 LB_SETCURSEL，LBS_NOTIFY时给父窗发WM_COMMAND/LBN_SELCHANGE。消息包装 ProxySendMessageInt 0x060001AE→ProxySendMessage 0x060001AD→SendMessageTimeout；已查此路径没有显式焦点调用。Combo父分支有不同 Expand 路径。当前fixture事件只更新合成状态文字和receipt；WinForms ListBox.WmReflectCommand 0x06002C71→OnSelectedIndexChanged 0x06002C5B→事件，没有显式Focus/Activate，仍不能保证Windows控件内部没有副作用。
- **本机 unmanaged Microsoft MSAA Proxy**：此 DLL 本身确有另一实现：QueryInterface 通过ISelectionItemProvider IID `2acad808-b2d4-452d-a407-91ff1ad167b2` 地址3116D0比较进入E4760，返回+0x50，将确证 vtable 2DB138 的 Select槽+0x18指向249400。普通 Select分支 `24950B mov r9d,2`→24951D调用1EA2B0（字符串3291E8=`IAccessible::accSelect`，虚表+0xA8）；Add/Remove flags8/16。源码诊断字符串所在块为 msaaproxy.cpp。**普通 Select 传 TAKESELECTION=2，不等于托管MSAA flags3**；特殊 radio role 分支不同。该实现没有在已查Select分支直接调用SetForegroundWindow，却仍会被前面的legacy客户端焦点机制影响。不要把COM-first的实际描述与.NET代理混用。
- .NET UiaCoreApi静态初始化0x06000214 通过 UiaRegisterProviderCallback注册 OnGetProvider 0x06000215；其客户端代理分支 ProxyManager.ProxyProviderFromHwnd 0x06000239 加载默认GAC代理程序集。注册精确类→base class(0x0600023F，读取WM_GETOBJECT class index或RealGetWindowClass)→partial WindowsForms→最后MSAA。ListBox exact class注册允许base匹配；普通nonzero-style/non-combo factory0x060004A7可返回WindowsListBox。真实self .NET FrameworkId=WinForm较符合 WindowsListBox/ProxySimple；但是主动停止额外class-only、未证实最终provider class。runtimeId 42/.../4/1仅作opaque匹配，两managed分支各自都可能生成相同 [3,index] 片段，不能据此制定生产分类策略。

## 公开设置边界与后续建议
- Microsoft正式文档： [IUIAutomation2 AutoSetFocus](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomation2-put_autosetfocus) 明确说明默认大多数动作模式执行前设置元素焦点；当会打扰时，该实例可配置自动焦点行为。安装 DLL 中 CUIAutomation::get/put_AutoSetFocus 位于1ABC90/1AC520，读写自身对象字段+0x364；不是一个全局系统焦点开关。旧.NET UIAutomationClient.ClientSettings公开仅注册代理程序集/注册代理两流程，当前helper是固定legacy PInvoke export，不可说直接设置另一个COM实例便修改现有.NET调用。
- Microsoft [ProviderDescription属性](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-automation-element-propids#) 数字30107是含代理来源的诊断字符串，不是写入权限或背景保证。
- 后续若实施：保持既有官方应用授权、read-only/高危/急停/scene/freshness、UNKNOWN不复投，优先在独立专用Windows会话做合法同条件比较，并以实际独立业务回读+守卫为准；新路线可在原有显式后台能力策略中选择，并非默默重投未知结果。不更改Windows全局焦点设置、不注入/修改系统DLL、不为所谓成功解除守卫、不使用用户活动窗口复验。
- 这份报告只记录根因机制、证据、归因边界。不包含系统或插件修改、不声明已经修复、不登记一个“真正后台通用Select”的新能力。
