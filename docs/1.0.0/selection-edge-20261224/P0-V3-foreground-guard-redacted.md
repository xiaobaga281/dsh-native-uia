# V3 双专用夹具：真实展开时前台变化中止｜2026-12-24

用户单独明确授权两条新 V3 候选绝对路径的新会话，并同意不抢用户焦点、不截图、不系统输入，90秒内一次受控真实选择和新树/独立业务事件验收。冻结入口：guardian-dual-v3-candidate.py SHA 4215560e71c23ee87534658f5c7c472f635fe7aceca43ff64e7cf2712e4e8b8b、launcher c39e488dba3ad7f8e6ef2983ca50c5ee425e523c3bb98cc15551d109ba375882、probe e9b8c06b1fa57962e597fdc5e7e671bd9ab5bae2b349ef76381c135070e8bfde。启动前对两真实候选二进制、入口脚本hash以及本次授权 scope 做了核验，依实际 public listApps 返回的 opaque live ID 选择，非路径/标题猜测。没有更改正式D。

## 真实结果

- 17:57:43.701 +08:00：实际临时宿主/御屏提供方 active/binding:true；44.581 公开 live 共9条，两V3专用路径各唯一返回。
- 44.759 WF、45.163 WPF 新实际官方原版「本会话允许」卡，完整名/选项/授权scope与本轮用户明确授予一致；仅临时会话，无永久保存。真实 public listWindows 唯一绑定及完整新树/公告 **2/2**。WF 实际 ComboBox 广告 ExpandCollapse.Expand/Collapse，WPF 另 SynchronizedInput.StartListening/Cancel（未调用）。
- 45.340 确认双角色已全部真实绑定；WF再次读取同窗完整新树、唯一初始状态与控制身份，45.510 查询最新公告；45.522 开始 public performAction(ExpandCollapse.Expand)，序号14。实际脚本已过此前TDZ位置；没有出现脚本TDZ或匹配错误。
- 25ms外部守卫随即记录 **foregroundChanged=true, mouseChanged=false, desktopChanged=false**，依约立即终止整个隔离job；无恢复前台、无再次启动。未取得展开原生回执，因此展开是否完成未知；根据严格顺序无后续 SelectionItem.Select 派发、无 WPF 业务动作。WF 与 WPF 独立回执均为 ready:Default，业务 commit数0，本轮没有实际选择结果及业务新树证据。
- 守卫布尔说明检测到了前台变化而非物理指针变化/输入desktop切换；变化与真实原生展开调用有明确时间邻近，但单次不足证明变化由产品/该action导致（不能排除其他前台变化来源）。不得为了测试通过放宽原守卫。不作成功率估计，也不称这一未知展开为产品失败。测试自有进程在退出后复读0，用户立即解除静置。无跨会话权限和无其他应用数据。

探针 SHA256 3ea71b8ee9f5d737d29d3c8e024ab2a91844e63e5b26d8a39bc85117c14e6d93；两独立业务receipt SHA256 a85f17484ba2fc35806c97a2cbc64c64a0438281213b26553c9158af2f4f40cd。实际终止日志：Guard stopped: foregroundChanged=true mouseChanged=false desktopChanged=false; stop test Job; never restore focus。实际执行工具退出1，不是产品动作结果。

## 建议的真实验证路径（需新的明确用户决定）

不再重复当前需要保持其他应用前台的活动 desktop 展开实验。若只验证公开 SelectionItem.Select 基本语义，优先使用受控、初态已可见、已公布 SelectionItem.Select 的内联 ListBox 选项，不先 Expand，无系统输入；独立接收器事件与新树双确认，仍保原守卫。若要验证真实 ComboBox 展开/浮层行为及区分控件主动焦点变化与产品路径，则应另安排专用Windows测试会话/环境（无用户工作窗、真实官方宿主支持且合法授权），或在用户明确许可的专用窗口已前台时进行独立对照；不复用旧会话，也不绕过当前官方发现/授权或随意改变既有安全边界。当前不实施新的测试，不自动重发不确定操作。