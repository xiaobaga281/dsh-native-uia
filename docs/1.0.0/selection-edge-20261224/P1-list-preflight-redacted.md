# 无需展开的内联 ListBox 后台选择｜受控验收准备

此文件只说明新测试夹具与隔离预演，**没有启动真实测试窗口，没有正式应用授予，没有实际 UIA 选择**。它不是已发现的 ComboBox 展开前台变化问题的修复，也不替代后续独立专用环境中的 ComboBox 对照。

## 测试 scope / 真实最小目标

新候选的两个独立专用 Windows 测试程序仅含初始选项 initial、两个可见业务键 alpha/beta、每轮应用自身独立 nonce/reset/commit 事件与可访问状态标签。WinForms/WPF 窗口不激活、分列不重叠，处于用户单独同意的受控短时试验条件时才启动。候选绝对路径下次须经用户确认新会话权限并由真实公开 listApps 唯一返回 opaque ID；真实卡必须精确 subject、当前会话批准选项及先前明确范围一致，不能沿用旧临时会话/示意卡或永久授予。

每个独立轮：fixture role专属控制文件准备初态（抑制reset的SelectionChanged commit），确切12hex nonce的独立 reset event；实际 public bridge 同窗新完整树唯一trial状态、最近确切可见List/唯一目标item、非offscreen且有效bounds/目标中心在同List和当前授权窗范围，实际 listActions 广告 SelectionItem.Select；仅调用一次该原生方法，不经 Expand/Scroll，拒系统输入/截图/其他应用。真实回执明确且恰1当前nonce选择commit、同窗新完整树唯一新key与owner/几何一致才成功；若选中标记显式false拒绝，若初态已是目标拒绝；回执前后append-only，轮间已接受receipt严格一致、最终10次每role和10个独立nonce矩阵再次核验。未确认、不派发、未知、异常、前台变化立即停，不自动回退至指针/点击/系统输入或重投。先WF和WPF各一次证明，再依次交替alpha/beta累计N=10/role。N10未完成按实际分层统计，不自动追加会话。

90秒上限，原25ms等待守卫任一鼠标/前台/输入desktop变化即停整个隔离Job、不恢复焦点。增加可选的隐私分类缓存：仅本次独立profile registry自报且Job内实际专用窗身份，专用Job枚举成员、membership复核后验证已知帮助进程exe路径；先job_stop后纯内存分类，日志只布尔和类别。明确fixture main、scoped overlay（已知精确路径且属Job）、test-job-other、other-or-unclassified或fixture-other-unproven。当前内联夹具不创建弹窗，若另一同fixture HWND但无已知owner证据，不强称owned popup；外部窗口不读取标题、路径、身份，不保存用户PID/HWND。可选诊断失败仅unknown，不影响原停止或业务判断。

顺利时两框架各首个真实充分回执预计15–25秒，N=10/role预计30–60秒（非实测），最多90秒；需要新的明确双程序会话授权与方便的静置时段。未进行真实性能/成功率测量。

## 已验证预演

真实现行public object bridge + 新探针完整run源码仅加离线测试导出，纯内存fake host与独立模拟app回执：**20/20** 单一模拟会话两角色各N=10、实际命令中仅原生SelectionItem.Select一试次一次，明确alpha/beta交替、nonce一致、最终append-only完整矩阵。**38/38** 控制/负例：授权主体/范围/永久选项/超时/缓存、缺失/重复应用、错窗/树身份、截断不可读、最近List owner错/隐身/几何缺失越界/重复目标/已选、广告缺失、reset超时/错误/重复、拒绝/派发错误/未知/守卫取消、错误key/nonce/双commit/未提交、维护前台回执拒、post几何变化/UIA显式未选/误导状态marker、轮间额外commit等。mock session和question hook均释放；异常或不完整不由host退出0冒充业务通过。

真实C# fixture方法的纯内存独立验证106/106（reset不计业务提交、role与nonce隔离、重复命令不重置；未创建任何WF/WPF窗口）。独立审查复核guard/proof helper、scope-aware AST与最终全链。所有依据是预演，不是真实桌面结果。

## 冻结文件

TEMP `C:\Users\25616\AppData\Local\Temp\Yuping-P0-20261224-bind17\scripts` 下：
- fixture-list-v1/ListFixture.cs SHA256 93f6f13db66864d90f2004bb0c97e6393d8b67b55419ae99d6dc002bb64665d6
- fixture-list-v1/YuPingP1_List_WF.exe SHA256 9a1842f790111714c683c61c34d28b1fc2a1b55db0a37ad30594995dc6d7612d
- fixture-list-v1/YuPingP1_List_WPF.exe SHA256 fb699647ff09bfcb23450e6d71b34436bdc6128d011db7c277f4c9986cdc228d
- probe-list-corrected.mjs SHA256 6a0b7511cdb985c9763a145a705e5f96513261c502e22612e60e82a25a362584
- qa-list-corrected.mjs SHA256 98f9fefa04a6d62c023f69b3609904e2b8a86e49f5e817ae10f890bca38ad855
- guardian-list-corrected.py SHA256 f2872c253a4caf1d35142df08b67b7a856e35540ef133f0f2567a6eb22e97b84
- test-list-full-bridge.mjs SHA256 11fa1252e9531f9ac3a544149a1e78925deeb939a75924d0d0c278a44dfce33f
- offline-list-bridge-1798107408076/summary.json SHA256 67619b5baa5d6ad9c34d0f66529955aa3efca3dd41edf261c387b659bfc76a3e

正式插件源、官方宿主、系统输入/安全设置均未修改。