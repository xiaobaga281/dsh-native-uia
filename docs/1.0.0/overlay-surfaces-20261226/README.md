# 通用浮层操控增强：同进程可见子表面与悬停停留（2026-12-26）

本次只增强通用能力，没有新增应用名称、进程名、窗口类名或标题特判。QQ/微信表情选择器等自绘浮层只是验证动机之一；实现按 Win32 窗口拓扑和 HWND 工作。

## 变化

- `computer_popup action:"list"` 在原有同进程可见顶层窗口之外，枚举同一进程可见顶层窗口下的可见子 HWND（递归子窗口），并以 `surface:"child"`、`parent`、`root` 输出。按客户区面积有界展示（最多 24 个，默认清单只展示前 4 个），可用 `includeChildren:false` 关闭。
- 绑定、`capture`、`move`、`click`、`scroll` 对子表面同样生效；身份指纹仍是 HWND + PID + 类名 + 完整标题 + 客户区。`BoundTarget`、前景判断、`WindowFromPoint` 命中与 `HitPopupChild` 改为按父子层级判断，不再假设目标必须是顶层窗口。
- 子表面优先用 `PrintWindow(PW_RENDERFULLCONTENT)` 自身渲染（失败才退回桌面合成裁剪），并报告 `clippedByAncestors`；超出虚拟桌面仍报 `clipped`。没有遮挡泄漏或新授权范围：仍限定在锚点进程、仍需官方应用授权与观察绑定。
- `computer_popup action:"move"` 增加 `hoverMs`（1–5000ms，整数，可取消）：消息或系统悬停移动派发后在原共享窗口队列内停留指定时间，用于触发悬停后出现的下一层浮层；之后用 `list` 重新确认。它是停留，不是弹窗已经出现的证明。
- 发现/安全复核仍保留：每次写前读 `list` 核对原始与最新指纹；读/写复核 `observationScope`、官方守卫与 `beginGainSceneWrite`；共享 PointerHub 同窗队列与官方写等待未变。

## 证据与边界

- `scripts/popup.test.mjs`：36→37 项通过。新增 mock 子表面 `list`/`includeChildren:false`/`capture`/`click`/`move`/`scroll`、`hoverMs` 参数约束与取消；并编译运行 `scripts/popup-child-surface.test.cs` + `worker/bin/popup.cs` 的离屏 WinForms 夹具：父窗（-6000,-6000）内自绘 `SurfaceProbe` 子控件被 `LIST` 以 `surface:"child"` 返回；`CAP_BOUND` 以 `PrintWindow` 成功；`MOVE_BOUND`/`CLICK_BOUND` 的 `WM_MOUSEMOVE`/`WM_LBUTTONDOWN`/`WM_LBUTTONUP` 由该子控件 WndProc 记录；移动子控件后旧绑定 `CAP_BOUND` 返回 `TARGET_CHANGED`。未显示或激活可见窗口。
- `scripts/token-budget.test.mjs`：固定提示词为多出的子表面与 hoverMs 指引按实测重定到下一百（full 2200/noBatches 2100/noPointer 2000/parallel 2600），没有删减语义。
- `scripts/verify.mjs`：最终完整离线门禁 88 项通过，0 项失败（含宿主包 0.4.0-alpha.2 兼容回归）。
- 未运行真实 WeChat 或真实桌面浮层点击；未修改官方签名原生输入可执行文件。实际自绘应用是否将浮层建立为独立顶层、可见子 HWND 或仅同一窗口内绘制，取决于该应用，工具现在覆盖前两种显式 HWND，第三种仍可结合现有窗口截图+OCR+官方窗口坐标动作。
