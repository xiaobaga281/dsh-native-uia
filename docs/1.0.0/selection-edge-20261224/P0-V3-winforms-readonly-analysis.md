# WinForms 原生下拉的只读溯源与 QA 守卫口径

V3 实际证据与停止条件见 P0-V3-foreground-guard-redacted.md。只读检查本机 .NET Framework 4.8.10001.0 WinForms 实际 GAC assembly（SHA-256 ce60e5fecf60f3f394988ca439084296ca099711d90a1e179fdaf4fb2d74ee50）；通过 Reflection 读取方法 IL、resolve method tokens，不实例化、调用控件或操作真实桌面。

观察到的 managed accessibility 实现：
- System.Windows.Forms.ComboBox+ComboBoxExAccessibleObject.Expand：IL_0002 调用本类 ComboBoxDefaultAction(Boolean)，传 true；
- ComboBoxDefaultAction：IL_000f 查询 DroppedDown，若与目标不同，IL_001e 调用 ComboBox.set_DroppedDown(Boolean)；
- ComboBox.set_DroppedDown：若无句柄先 CreateHandle；IL_000f 常量335（十六进制0x14F），IL_001c 调用 Control.SendMessage(Int32,Int32,Int32)，显示时参数 true→-1；对应 Win32 CB_SHOWDROPDOWN。
- 这条 managed方法路径本身无显式 SetFocus / SendInput；发送给 Windows 控件的下拉显示消息可能触发实际弹出/焦点变化。此次公开宿主真实广告 ExpandCollapse 不等同能确认调用的是该 managed accessible object 而非Win32 proxy，故IL是本机框架行为证据而非此次具体provider调用栈。未反推焦点改变发生的精确原因。

微软第一手技术资料：
- [CB_SHOWDROPDOWN](https://learn.microsoft.com/en-us/windows/win32/controls/cb-showdropdown)：显示或隐藏标准 ComboBox list box，无保证前台窗身份不变。
- [.NET Framework ComboBox UIA control type requirements](https://learn.microsoft.com/en-us/dotnet/framework/ui-automation/ui-automation-support-for-the-combobox-control-type)：父控件UIA ExpandCollapse，选项子树和键盘焦点语义是控件自身实现。
- [GetForegroundWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getforegroundwindow)：返回当时前台窗句柄。此前 V3 守卫比较前台 HWND/PID 与原始只存内存基线，分离指针位置、输入桌面三个布尔，仅输出类别布尔。一次采样不保证检测到所有短暂变化，但检测到的非同一前台窗身份按既定条件即应停止；没有记录改变后属于自有夹具、测试宿主、其他/未知，因此无法判断类别，也无法断言是 native helper、系统Popup、视觉层或用户/其他程序主动切换。即使未来确认是自有弹窗，本轮用户授权明示不改变前台，因此停止不是守卫逻辑误判。

不增加、不修改产品或官方 helper、权限或测试安全边界；已停止全部可见测试。下一轮如用户另行决定，应优先在程序初态就可见的独立 ListBox 测真实 SelectionItem.Select（一次动作+独立事件/同窗新读，不经Expand），在明确授权范围内诊断其一般选择链；ComboBox Expand/浮层则在专用、无用户工作窗且官方支持的合法测试环境或用户明确同意此专用夹具本就前台的场景做对照。不能用 ListBox 结果冒充 ComboBox 完整实机通过。