# 御屏通用能力调查：原生选择导致前台变化的根因机制结论

**2026-12-24｜DSH官方 0.4.0-alpha.1 / 御屏 1.0.0**

## 结论

已定位机制层根因：**Windows UI Automation 的 legacy 原生动作接口会在选定动作实际交给控件 provider 之前自动尝试设置焦点。** 当前官方及御屏复用的 .NET Framework `SelectionItemPattern.Select` 路径属于这类接口。`systemInput=false` 只禁用显式系统输入路由，并不关闭该 Windows UIA 自动聚焦机制；官方stock零prepare监听也不会改变它。因此不能把此次异常归因于御屏鲸鱼动画、视觉指针或仅御屏的prepare监听。

本机实际二进制机制、正式微软API合同及两次严格授权实机观察相互吻合。这里已明确找到能够解释现象的真实公共系统路径，而非只凭调用时序猜测。两次历史实机均因前台守卫及时中止，**没有捕获历史原生调用栈或动作回执，不能宣称已观察具体函数在当时每一次执行，也不能断言选择动作最终发生或成功**。

## 一、实机交叉证据

| 项目 | 御屏（18:19） | 官方 stock（18:37） |
|---|---|---|
| 目标 | 自建 WinForms 可见内联 ListBox、唯一未选中alpha、独立nonce | 同一已编译夹具的新实例和新nonce |
| 官方授权及真实读树 | 当前会话正式新授权、绑定、完整读树、Select广告 | 同样正式新授权；真实唯一live identity、完整树、Select广告、新快照 |
| 系统输入与视觉 | 禁止系统输入；御屏路径 | `systemInput=false`，0 prepare observers、官方stock，无御屏视觉路由 |
| 唯一动作开始 | 18:19:29.011，第17 public call | 18:37:51.450，第11 public call；51.453观察到windowMatches=true/systemInput=false的public submit，仅提交阶段 |
| 独立守卫 | 前台变化=true，mouse=false，desktop=false，目标类别=self fixture-main | 完全同一类变化 |
| 验收终态 | 原生结果UNKNOWN，0业务commit，清理0 | 原生结果UNKNOWN，0业务commit，清理0；没有重复或第二臂 |

两端原生助手使用严格同字节官方签名EXE `1e93c1433cf047d35d6a9e1a6652e670dbe9f089e4e0e3ffe661b58630a9c9c9`，版本0.4.0-alpha.1，commit30555dc7f7cc1e0e88573621ef7839e155cd7deb。官方stock通过其正式 `helperPath` 配置指向39文件校验过的临时原厂包；实际御屏27 pinned文件中25个共有运行载荷字节一致，manifest/config语义一致。未修改正式官方安装、插件或权限。

此次两真实运行的最后一个 `listActions` 均先验证当前目标与广告。Stock #10在18:37:51.449完成后尚无守卫中止，下一毫秒进入首次Select；真实原生源码显示listActions同样经过Selected+Accessibility.Element，进一步缩小差分。25ms守卫不是物理每一瞬间监视，因此不因该时序绝对排除任何短暂副作用。

## 二、实际本机二进制与官方合同交叉证明

**Windows系统组件**：`UIAutomationCore.dll` 7.2.26100.9949（SHA256 `700B3A777365185A749B962F91B6FC5B0A7A81161980C39D5A9C71A8384FDB98`）；`UIAutomationClient.dll` 4.8.10008.0（SHA256 `1B773AB910B09AC7887B7EE1264731CEFE76D6255CE958E96FCF681380FB6C2D`）。独立静态二进制审查核对的是这台机器的原文件，以下地址均为该文件的RVA，而不是运行时地址。

1. 官方/御屏共享原生helper `performAction` → `AccessibilityActions.ResolvePerform`（0x0600012A）→ `TryGetCurrentPattern`（0x06000ABF）→ 实际调用的 `SelectionItemPattern.Select` delegate（0x06000CD0）。官方解除系统输入时不会自动激活；显式activate另一路需对应系统输入路由，当前未走。stock不存在prepare observer。
2. 本机.NET `SelectionItemPattern.Select` 0x060000D4 → `UiaCoreApi.Select` 0x060001A2 → P/Invoke 0x060001EE → `UIAutomationCore.dll!SelectionItemPattern_Select`。
3. **Windows二进制关键因果链**：`SelectionItemPattern_Select` export RVA `0x19D7D0` → `0x19BB8C`（patternId=10010，focusFlag=1）→ `0x19B4B8`；在 `0x19B51F` **先调用 `0x19B568(node,1)`**，之后才进入 Select provider COM 虚表调用链（`0x19C69C`）。
4. **独立功能身份校验**：Windows同一DLL的明确 `UiaSetFocus` export RVA `0x19FE60` 在 `0x19FED1` 直接调用同一个 `0x19B568(node,1)`。因此前置函数不是根据方法名推测得出的普通准备步骤，而是实际系统焦点路径。其他动作（Selection Add/Remove、Invoke、Value.SetValue、Toggle）也可触及focusFlag=1；ScrollItem.ScrollIntoView在该实现中传0，与之区别。这并非每种应用都一定变成前台的承诺。
5. 微软正式文档 [IUIAutomation2::put_AutoSetFocus](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationclient/nf-uiautomationclient-iuiautomation2-put_autosetfocus) 说明多数有副作用的控制模式动作默认先聚焦元素；API为现代COM客户端提供关闭该**客户端自动聚焦**的正式选项。这与实际机器legacy导出调用顺序一致。不是系统输入权限开关的语义。

**补充分岔排查**：managed MSAA代理能主动Focus，专用 WindowsListBox代理普通单选走LB_SETCURSEL等；同一自有目标的private desktop只读实测发现，纯COM-first返回unmanaged MSAA描述，而.NET-first自动加载managed proxies；同一个managed节点使用原只读内部wrapper获取30107与紧随COM描述SHA及runtimeID一致，但描述仍是未命名CLR provider。因此不必猜实际控件proxy分支，自动焦点已在共享UIAutomationCore动作前置得到更强的独立证据。自有只读三轮未做任何Select、输入或激活，也不能当真实产品控制成功。

其他微软官方参考：
- [UI Automation Provider Select 合同](https://learn.microsoft.com/en-us/windows/win32/api/uiautomationcore/nf-uiautomationcore-iselectionitemprovider-select)
- [IAccessible::accSelect（选择和焦点行为）](https://learn.microsoft.com/en-us/windows/win32/api/oleacc/nf-oleacc-iaccessible-accselect)
- [客户端代理机制](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-clientsideprovider)

## 三、当时研究限制及最终路线（2026-12-25 更新）

1. **无需重复原用户桌面试验。** 已有同原生助手AB实机、真实Windows二进制、微软API合同和独立只读provider证据。两次原UNKNOWN保持终态，不重新派发同一目标，不自动切换系统输入，不改变前台守卫/许可/撤销/UNKNOWN语义。
2. 优先考虑官方/Windows真正明确支持的后台路径，并根据控件自身实际支持的语义、独立回执和fresh proof在**首次派发前**选路。例如现有经授权的窗口绑定 `computer_mouse`，只在不同新fixture、新会话、新nonce、独立新授权与严守guard情况下验证一次；不是给原UNKNOWN补投，也不把投递成功当业务成功。
3. 现代 COM 客户端可改变其自身自动聚焦设置，但不能改变已存在的 legacy 调用方式或保证 provider 不激活窗口；该实验路线已正式关闭，不再研究、实现或以另一客户端替换官方执行器。只使用用户已确认的官方内核和现有增益层。
4. 不建议修改Windows系统焦点策略/全局焦点限制、patch系统DLL、替换未授权二进制、在产品强制拦截系统焦点、给前端新增伪开关、禁用既有prepare/视觉、把 `AddToSelection` 等不同语义当重试备用。没有证据要求变更视觉实现或新增顶层工具。

## 四、可复核证据和工作边界

- 真stock原始脱敏证据：`run-stock-a8d92c81-0380-4490-b1b5-50a09697d221/probe.jsonl` SHA `A8EE8BE26D55493A343DDA92BF5587DC2CC2673F047391A39FB60160C18CBDDF`，独立合成receipt SHA `913629160893E609090B89ECBB48E0DA2E6A47B26FCAFCEE4BA458D0AA68FAB1`；stock对照详细报告 SHA `660B75A57CF093A078F66D2E8E05EF9EBDE5FAEC41B5EE06FC2288C3AEB74EB3`。
- 私有自有节点三轮只读证据报告 `ProviderDescription-readonly-evidence.md` SHA `6386E9083410AE84697A7C1779296E5F48D001330EAB21AE760240A5B26B06D7`。
- Host/Native阶段预先调查报告 `P1-select-cause-stage-analysis-redacted.md` SHA `D50100644C72B948EB7A2D2CD7D563D359C7AA45FBE27590EDC51AC30845432F`。其内包含额外TEMP诊断钩子真实no-window registration（1381ms，0desktop/no prepare/未给权限/未arm）和20个纯mock检查；没有实际使用钩子执行Select。当前根因机制已有更直接系统静态证据，不再为收集额外日志重复用户桌面。
- 相关README/PROJECT、Computer Use的后台操作/只读重读/权限和UNKNOWN语义审查表明：只需把此次诊断作为真实证据与“系统输入关闭不等于所有UIA动作都不聚焦”的限制说明同步，不宣称有新可用功能、新工具或后台成功率提升。正式文件/安装/用户权限未在本诊断任务修改。

**最终状态：机制已定位；真实业务动作结果仍UNKNOWN，原后台验收未通过。用户无需再次暂停工作。本任务不做生产改动。**
