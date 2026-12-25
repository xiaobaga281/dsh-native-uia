# 官方后台点击：DPI 接收夹具

这个 WinForms 窗体只记录自己收到的消息。它不发现或操控其他窗口，不发送输入，不替代官方执行器。源码放在非发布文档区；编译所得 EXE 和每次运行的日志都留在临时目录，不安装、不签名、不打进插件。

## 先做不碰桌面的检查

在本目录运行 `node --test check-receiver.test.mjs`；测试用手工构造的日志验证检查器能拒绝“点 Beta，实际选 Alpha”等假阳性，**不是**真实 DPI 验收。Windows x64 可执行 `$exe = .\build.ps1`，只编译并返回临时文件路径，不启动。

## 真机流程（仅在本次获准后）

1. 确认可以正常退出并重开 DSH，不中断他人任务，检查御屏服务是 `embedded / active`。先记下独立 DSH 测试会话开始的真实 UTC（这一步在启动夹具前），只给本夹具授权，不使用系统输入，也不操作其他应用。不具备测试屏幕或批准，记录“未测”；不擅自改全局显示设置。
2. 一次运行指定一个 DPI 感知模式（`unaware` 或 `pmv2`）、一种行高（`compact` 12、`tall` 26，单位是**接收窗口自己的客户区单位**）和一个实际显示缩放（100/125/150/200%）。下例为 150% 显示器上的紧凑行。正式执行前用新日志路径；窗体拒绝覆盖已有文件。
   ```powershell
   $exe = .\build.ps1
   $log = Join-Path (Split-Path $exe) 'unaware-compact-150.jsonl'
   & $exe unaware compact $log
   ```
3. 用宿主已有的官方 `cua` 入口授权并绑定唯一标题 `YuPing DPI QA <run>`。记下真实宿主会话、工具步骤、目标窗体标识及本次 run，保留该窗的授权与审计回执；不用私有 IPC 或其他鼠标当替身。获取新树，保存 `details:true` 的名称、ID、控件全局 bounds，以及控件初态。初始三栏为空、列表无选择。
4. 用正常 `click(elementId)` 点 Button Alpha 一次；用 `setValue` 把 Field Alpha/Beta/Gamma 分别写成 `qa-one` / `qa-two` / `qa-three`，同窗独立读回三栏。取新树，在**一个** `cua_run_code`（或同一经授权共享 PTC 执行）里从该快照依次点击列表项 Beta、Gamma、按钮 Record Batch，各一次；保存该工具调用及每个原生回执。读回列表项 Gamma 的 `selected` 状态。任何未知结果只观察，不自动重发。
5. 在同窗取新截图，由图像本身定位 Beta，从**这个截图的像素**发一次 `click([x,y],{normalized:false})`。保存截图的原尺寸和所用坐标、回执；独立读回 Beta 已选中，然后点 Record Batch 一次。正常关闭本夹具，勿手动点击列表或按钮补证据。若一步出错，保留截至该步的失败记录，不继续拼成功日志。
6. `node check-receiver.mjs "<日志>" unaware compact 150 <宿主所见run> <宿主所见HWND> <该次测试开始UTC>` 由独立宿主记录提供 run、HWND 和时间下界，不要从夹具日志抄回作为预期。检查器自动断言本窗收到的下压/释放逐对同点、实际选择顺序、最终两次业务快照。原始 JSONL 同时记下原始 WM_LBUTTONDOWN / WM_LBUTTONUP lParam、每个事件的 UTC、拆分后的客户区 x/y、实际行矩形、物理窗口矩形/客户区原点、窗口 DPI、原 DPI 感知下的矩形，以及 GetScaleFactorForMonitor 原始值。该 API 在兼容模式可能报 140%，并不等于实际 1.5× 虚拟化；检查器以窗口 DPI × 物理/原生矩形的宽高比例（允许 2px 边缘舍入误差）唯一确定被声明的缩放档位。六个下压/释放采样点的窗体与列表几何、缩放必须和启动时一致，业务事件序列必须精确匹配。未监视桌面其他输入，也不能排除采样点之间移开又移回；任何已知干预都使本次样本无效。
7. 检查器**只签收接收端结果**。将它的 run / HWND 与本次 DSH 官方授权、工具与审计记录、三栏回读、两次 selected 回读配对，并核实 `useSystemInput=false`、同一批次及步骤 5 的最新截图，方可填写真机验收。缺一项保留“接收端通过／宿主未证实”，不虚报通过。矩阵每格单独列 `pass/fail/not_run`，不得把一格外推到其他缩放、模式或应用。原始证据只存本地；只归档去敏摘要，不归档截图或 EXE。

## 坐标对照

- UIA `getAccessibilityTree({details:true})` 的 bounds 表示**全局物理屏幕**几何；负原点在多显示器上可以正常。具体提供者返回的几何也可能有误。
- `click([x,y], {normalized:false})`（或省略 normalized）使用本次同窗**最新返回截图图像内**的像素，不是屏幕绝对坐标，也不是 Win32 子控件客户区。不要直接把 UIA 中心、桌面截图坐标或浏览器缩放后的预览尺寸交给它。
- `{normalized:true}` 的整数范围为 0–999，表示当前窗口宽高的千分位，而不是 DPI、百分数或屏幕绝对坐标。使用本次同窗的有效观察或截图，不复用其他窗口的范围。
- 仅作诊断时，可用同一时刻同一物理框的屏幕原点和屏幕尺寸将全局点投影到最新图像：`imageX=(globalX−frameLeft)×imageWidth/frameWidth`，y 同理。原点、缩放、裁切或时间对应关系无法证实时不要推算点击，照图定位。夹具记录的客户区原点不是截图原点。不存在通用的“乘 1.5”补偿。
