# 虚拟指针与真实输入同步（0.10.10，本地候选）

## 当前行为

`computer_mouse` 的 move、click、scroll 与拖拽起点走同一窗口队列。开启动画时，保留箭头样式、颜色、贝塞尔路径、涟漪和回弹；普通行程最多 54 ms，连续快速输入最多 9 ms。真实按下不再靠“估计行程 + 固定 16 ms”开闸：它等待该请求对应的目标位置已写入 WPF 视觉树，且点击/拖拽的按下颜色正确，再于本轮 WPF 渲染处理返回后复核并通知原输入队列投递。双击的第二次按下/抬起跟随真实消息；拖拽后的指针读取本次拖动实际投递的最新坐标。成功反馈和装饰尾波不另发输入。

关闭动画时输入不等绘制线程。同窗依次执行，独立窗口可重叠。开启动画但绘制不可用时，单次视觉等待总预算 120 ms（不是完整调用耗时上限）；不会因超时重发输入，也不把未观察到的帧算作同步。原地点击可能付出接近一个渲染节拍的代价。官方 `cua` 和独立弹窗提示仍是异步视觉反馈，不能据此推断它们的实际按下时序。

[最新交付版同机对照、原地连点与多窗验收](../pointer-timing-acceptance/latency.md)

## 历史同机对照（V5）

新旧交付 EXE 在未激活的 Windows 私有桌面运行，使用合成 Win32 窗口；未改动业务窗口、系统光标、权限或日常 DSH。下表是每版本每路线的实测中位数 / P95，单位毫秒；单样本冷启动仅报一次耗时，不估百分位。

| 场景（统计终点） | N / 版 | 改进前 | 改进后 |
|---|---:|---:|---:|
| 非连发长距点击，窗口收到按下 | 16 | 428.92 / 439.74 | 62.30 / 63.97 |
| 连续长距点击，窗口收到按下 | 24 | 403.96 / 438.71 | 24.72 / 27.21 |
| 原地点击，窗口收到按下 | 12 | 0.47 / 0.79 | 10.04 / 11.42 |
| 原地滚轮，助手返回 | 8 | 0.52 / 4.28 | 0.97 / 4.96 |
| 关闭动画，助手返回 | 8 | 0.48 / 0.91 | 0.38 / 0.91 |
| 首次冷启动点击，窗口收到按下 | 1 | 143.38 | 156.09 |

另用同源测量构建的单调时钟对齐 WPF 回调与窗口消息。在 16 次非连发长距点击中，首次到位按下的 WPF 渲染回调与窗口收到按下消息之间的绝对时间差，P95 由 22.87 降至 0.34 ms。此回调不能代替物理屏幕显示时间。一次冷启动观察未取得匹配首帧（该次真实按下 141.24 ms），按绘制超时保留而非记为同步成功。助手返回滚轮消息不等于应用内容已滚动。

- [结构化结果与构建指纹](../pointer-timing-acceptance/results.json) · [逐条原始记录（gzip JSON）](../pointer-timing-acceptance/raw.json.gz) · [验证器](../pointer-timing-acceptance/verify.mjs) · [测量入口](../pointer-timing-acceptance/measure.mjs)。
- 当前交付 EXE SHA-256：`c788982a2fafbab0b8461cba2044d8b717a311a55c8fe02dac4e14ea5b2953a7`。上一轮基线：`34fbb7a8acf7fe79995b4229af3e76c964a3fe9bf9194c6cee7a634377205768`。
- 当前隔离宿主通过 239 项断言；DSH 0.3.0-rc.4 原版参数编译到真实 WinForms 窗口的端到端验证 13/13。它们与下方旧记录、WPF 测量和业务窗口验收分别计数。

## 历史验证：前一候选的估时方案（保留原始记录）

以下记录对应上一轮工件，不是当前候选的行为说明或性能：

## 观感问题

`worker/bin/pointerhost.exe` 收到 `pointer.move/click/drag/scroll` 时，旧实现先调用 `PostGesture(...)` 把 WPF 动画排队，然后立刻 `Native.PostMessage(...)` 投递真实窗口消息。`OverlayManager.Gesture` 的行程为：

```
TravelMs = 400 × clamp(0.45 + 0.55×sqrt(distDip/320), 0.4, 1.65)  // 约 160–660ms
```

所以长距离移动后紧接着的 click 常常先执行，虚拟指针仍在路上，视觉上就是“点击已发生、指针才到”。

## 修复

- `worker/bin/pointerhost.cs`：
  - `OverlayManager.Gesture` 返回本次动画计算的 `travel` 毫秒（首帧/禁用动画/无 overlay 时为 0）。
  - `PointerHost.PostGesture` 从 fire-and-forget 改为 `async Task`：经 `overlay.Post` 排程，并用 `TaskCompletionSource<double>` 取回真实 `travel`，等待 `ceil(travel)+16ms`（一帧）后才返回。
  - `ExecMove`、`ExecScroll`、`ExecClick`、`ExecDrag` 的首条真实 `Native.PostMessage` 之前均 `await PostGesture(...).ConfigureAwait(false)`；等待被取消时在现有 `CancelRequested` 检查处直接返回，不发送任何按钮消息。拖拽在动画等待后补一次取消检查。
  - 保留绘制不可用回退：若 WPF dispatcher 在 **120ms** 内未确认排程（如被 gate/卡死），`PostGesture` 立即返回、真实输入照常投递；`overlay` 恢复后只保留同一指针槽。动画关闭（`winAnimOn:false` / `animate:false`）时 `travel=0`，无额外等待。
- 注意：这只同步 `computer_mouse` 的 pointerhost 路径。官方 `cua` 的 `overlay.cue` 与 `computer_popup` 的 `popupCue` 仍在各自路径中异步显示（前者是只读反馈层，后者在动作后重放提示），本轮未改。

## 回归与验证

- `scripts/pointer-host.test.mjs` 新增 T2b「真实输入等待虚拟指针到达目标后再派发」：长距离 `pointer.move` 与 `pointer.click` 的返回耗时、以及日志里 `WM_MOUSEMOVE` / `WM_LBUTTONDOWN` 到窗时间都断言 `>=150ms`；绘制线程 gate 关闭（暂不可用）时真实输入有界回退、不等待恢复。**179 项断言通过**（见 `pointer-host-test.txt`，修改前 171 项）。
- 更新既有 T6/T7 的固定 `sleep(280/250)` 为先轮询真实 down 消息，避免依赖旧“立即投递”时序。
- `node scripts/pointer-e2e.test.mjs`：**13 步全部通过**，真实工具层/两窗口/取消/只读/弹窗等回归照常（见 `pointer-e2e-test.txt`）。
- `node scripts/pointer-hub.test.mjs`：85 passed, 0 failed（Hub 层未改）。
- `DSH_UIA_QA_ASAR=D:\DSH\resources\app.asar node scripts/verify.mjs`：**75 项通过，0 项失败**（修改前 74/74；新增 pointer-host 到站同步回归后为 75），见 `verify-after.txt`。
- `npm run check`：本轮修改 `pointerhost.cs`/exe 与相关测试后，已用本机 rc.4 的 `DSH_UIA_QA_ASAR` 复跑。

## 附注

之前 `docs/0.10.10/generic-enhancement/benchmark.md` 的 `mouse_move`/`mouse_actions` 测速是在 `winAnimOn:false`、`canRenderOfficialCue:()=>false` 下做的，不受本次动画等待影响；**动画开启时**的真实用户延迟按设计会增加约 `TravelMs`（最多约 660ms），这是解决视觉错位而付出的代价。若要求低延迟，可关闭动画（`winAnimOn:false`）走快速路径。
