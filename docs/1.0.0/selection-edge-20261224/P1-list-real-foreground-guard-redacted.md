# 内联 ListBox 首轮真实验证：检测到自有主窗前台变化｜2026-12-24

用户18:18:57+08明确选择本次新两专用内联ListBox同会话许可与短时测试，测试使用独立冻结 guardian-list-corrected.py f2872c253a4caf1d35142df08b67b7a856e35540ef133f0f2567a6eb22e97b84→qa-list-corrected.mjs 98f9fefa04a6d62c023f69b3609904e2b8a86e49f5e817ae10f890bca38ad855→probe-list-corrected.mjs 6a0b7511cdb985c9763a145a705e5f96513261c502e22612e60e82a25a362584，以及新候选两fixture-list-v1 exe hashes（WF 9a1842f790111714c683c61c34d28b1fc2a1b55db0a37ad30594995dc6d7612d，WPF fb699647ff09bfcb23450e6d71b34436bdc6128d011db7c277f4c9986cdc228d）。实际启动前都通过hash门禁；非激活、置底、无永久授权。

实际提供方 active/binding:true。WF/WPF两专用实际 returned opaque live ID唯一匹配，此次官方新卡主体/选项/范围与用户新许可一致，各仅本会话允许；真实公开listWindows、完整新树、唯一当前List内有效可见target、初态marker及真实动作广告 **2/2**。WF 实际 listActions 为 SelectionItem.Select / AddToSelection / RemoveFromSelection；WPF 还广告 ScrollItem.ScrollIntoView、SynchronizedInput.StartListening/Cancel（这些都未调用）。

18:19:28.747 +08:00 双角色绑定阶段完成，开始WF首个独立试次的准备，仅自有fixture reset。独立WF receipt为 ready:Default 加一个正确nonce reset:...:initial。公开第14调用listWindows、第15新树、第16 listActions均正常回执。18:19:29.010 试次WF1目标alpha、当前唯一目标已确认；18:19:29.011 开始公开第17调用 **performAction SelectionItem.Select**，未调用Expand、Scroll、坐标点击、系统输入或截图。

守卫随即记录：foregroundChanged=true mouseChanged=false desktopChanged=false foregroundCategory=fixture-main；stop test Job; never restore focus。立即停。分类是从本次已校验的仅自有Job/fixture主窗缓存得到，因此能证实前台转为本次受控的一个自有主窗，而不是任意用户应用或视觉overlay/owned-popup；未记录具体role或窗口身份（出于最小化），不能断言一定是WF主窗。物理鼠标采样未变化，输入desktop未变化。时间紧邻SelectionItem.Select，有再现的前台副作用嫌疑，但单次无完成回执/调用栈/外部焦点事件，不能将具体系统/provider/native helper导致视作已定因，不能断言产品必然不支持后台选择。

没有原生选择返回或任何业务commit，新业务回读未获。WF独立日志仅ready+reset（准备不是被测业务），WPF仅ready。此次实际试次准备 WF=1,WPF=0；原生Select调用开始 WF=1,WPF=0；确认派发/完成回执0，状态未知1；真实验证业务成功0、未知不是已证未成功，不能算0/10失败率。后续role/额外试次完全未开始。两专用进程已全部清理，用户可恢复操作，未主动恢复前台或重新启动会话，没有存储权限。

原始探针 SHA-256 27fa9d504f9b0988c69cd74c0629eea66095bc347077cf991f21717ee9788741；
WF回执 SHA-256 51a7373ced1a539d609bc2174989e76e53a830f70fe14e3439440b986f117b91，WPF回执 SHA-256 a85f17484ba2fc35806c97a2cbc64c64a0438281213b26553c9158af2f4f40cd。无正式D修改、系统输入、截图、外部应用操作。

## 边界与后续
此次删除Expand后仍观察到自有主窗前台变化。故不能认为避开Expand就保证后台不变，也不再重复当前用户正常工作的desktop测试。后续如用户另行决定，优先在专用Windows会话/环境中自有夹具已前台且可合法被操作条件下做官方原生 与 御屏 route A/B，并分开测前台状态及独立业务；无关于当前用户其他窗口的身份/操作。保持官方发现、真实授权与输入边界。不将本次ListBox未知选择冒作ComboBox测试成功，不放宽当前用户既定守卫，也不因守卫停止无证据地修改原生helper。