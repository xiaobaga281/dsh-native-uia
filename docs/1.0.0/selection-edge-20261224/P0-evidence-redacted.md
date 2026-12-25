# 0.4.0-alpha.1 受控窗口发现复核｜2026-12-24
本记录只计公开发现与授权入口，不是业务成功率。未使用弹窗原始句柄、系统输入、抓屏或日常应用替代绑定。临时测试程序各自有普通的 WinForms/WPF 下拉框，业务初值为 initial；本轮没有派发选择。

|实际运行阶段|WinForms / WPF|证据|
|---|---|---|
|独立、验证为未切入的私有 Windows desktop|两夹具各自回报 ready 且同一私有 desktop。实际御屏提供方 active/binding=true。公开 listApps 共8条，两个精确夹具匹配均为0。|脱敏探针结果：a6c577f29972dafceb760f4686c85dfbf5b2e925292edf09bef97bec9ca0b694。|
|活动 desktop，用户单独准许不激活、置底的短时专用夹具|两夹具均在 Default 受控进程 ready；前台和系统鼠标每25ms检查。公开 listApps 共10条，两个夹具各有且仅有一条 isRunning:true 的返回记录。逐个传原返回 ID 并指定 runningOnly:true，收到官方初次使用说明。|原探针 JSONL SHA256：d49be42172c6d167e66571b301dfcabd57fe916147b43fb2c55d9d137dc62ae1。二者不是同名猜测，不依靠 pid 匹配。|
|用户随后允许确认首用说明|再次启动两个专用窗口后检测到物理鼠标或前台变化，立即终止本次受控作业，未恢复或抢占焦点；探针尚未进入。独立复读自有测试进程数=0。|本次无 Got it 发送、无正式应用授权请求落定、无读/写/业务回执。|

本轮第二行 public listApps 字段确认为 id, identity, name, isRunning, discoverySource，Windows identity=null、无 pid。旧驱动强制匹配 pid 或 identity.executablePath 会漏过合法 live 记录；其两次 APP_NOT_RUNNING 证明旧精确路径选择未获运行状态，但不能仅凭旧驱动证明原生列表不存在目标。新驱动只在自建执行文件的绝对路径与一条返回的 live ID 精确对应时才尝试原样传该 ID，其他展示名仅作记录；若不是这一受控夹具、匹配数不是1或身份不明则不选。不得将该 QA 规则作为产品对所有 Windows ID 的限制；公开 ID 也可以是应用声明的 AUMID。

**分层结果**：两个专用应用的公开发现2/2，进入 getApp 首用信息门槛2/2；正式应用许可、应用句柄、读树、输入、实际业务成功样本均0。对业务结果无分母，不记成失败；御屏接管 provider active/binding=true 不等于任何目标应用已经授权。初次说明 Got it 与应用级「仅本次/本会话」授权不是同一步。

已核对项目规范、Computer Use skill、公开 Windows 指引和实际宿主入口。所有实测用临时隔离 profile；未修改正式插件、真实 DSH 安装、系统设置、窗口权限或用户应用。对后续建议：仅在新的方便时段、精确测试 app 的官方同会话授权后读树/选值，并以夹具事件和同一窗口独立回读做双证据；若自然鼠标或前台变化则立即终止，不重发。