# 御屏 0.10.10 未发布候选 · 真实 Edge 弹窗绑定截图实机验收

- 验收时间：2026-12-22 20:15–20:19（Asia/Shanghai）
- 候选目录：`D:\5\新建文件夹\plugins\dsh-native-uia`
- 授权对象：本次会话已授权的 Microsoft Edge（MSEdge），主窗口 `windowId=263752`，进程 PID `27444`
- 操作范围：只读枚举、截图与发送一次窗口级 Esc 关闭菜单；没有点击菜单项、没有输入文字、没有发布

## 结论

1. **正常返回**：通过已授权的 `computer_popup` 工具，对 Edge 的「设置及其他」真实菜单弹窗成功取得绑定截图并写入候选的弹窗截图目录。文件可读，PNG 签名为 `137,80,78,71,13,10,26,10`，实际像素 273×500。
2. **目标变化后拒绝**：保留同一弹窗的完整快照绑定，用窗口级 Esc 关闭菜单（列表中的同进程顶层窗口从 2 个变成 1 个，2753988 消失）后，以旧绑定调用候选原生助手 `capture-bound` 返回 `{"ok":false,"error":"popup identity changed before capture","code":"TARGET_CHANGED"}`，输出中没有 `pngBase64`，也没有产生新的截图文件。
3. **仍未发布**：package.json 的候选版本是 0.10.10；本地 market/index.json 的版本列表首项是 0.10.9 且没有 0.10.10；2026-12-22 读取 npm registry `dsh-native-uia/latest` 的 `version` 是 0.10.9。未调用任何发布动作。

## 过程与证据

### 1. 找到真实同进程弹窗

- 使用官方 `cua.getCapabilities()`：Windows，accessibility=true，screenRecording=true，sessionLocked=false，systemInput=false。
- `cua.getApp('MSEdge', {runningOnly:true})` → `getWindows()` 返回 `windowId=263752`（显示「dsh-native-uia - npm 和另外 1 个页面 - 个人 - Microsoft Edge」，isOnScreen=true）。appHandle 只在当前会话的 CUA 对象内存中使用，不落盘。
- 读取已授权窗口的可访问树，定位 `Button "设置及其他 (Alt+F)"`，元素 `42/263752/4/0/0/325`；`edgeWin.click(...)` 返回 `dispatched:true, effectStatus:'dispatched_unverified'`。其后由助手列表证实效果：同 PID 27444 出现 owner=263752 的顶层窗口 `hwnd=2753988`。
- 证据：`01-list-before.json`。该列表片段：PID 27444，anchor 263752，窗口 2 个；2753988：class=`Chrome_WidgetWin_1`，title 为空，owner=263752，client=(1953,114,626,1146)，dpi=144。

### 2. 正常绑定截图（候选插件工具路径）

- `computer_popup {action:"list", appHandle:<会话 getApp 返回值>, windowId:"263752", detail:"minimal"}`：报告可见顶层窗口 2 个，主弹窗建议 `popupWindowId=2753988`。
- `computer_popup {action:"capture", popupWindowId:"2753988", maxDim:500, ocr:false, includeImage:false}` 成功，返回：
  - 原文件：`C:\Users\25616\.dsh\native-uia\captures\popup-2753988-1797941782201-006d65f7-c34e-47f4-a03f-9b0fc27e0f2b.png`（验证后已归档到本目录 `09-live-popup.png` 并移走原 captures 临时文件，见 `10-cleanup.json`）
  - 客户区 626×1146（物理像素），输出图像 273×500，弹窗原点 (1953,114)，DPI 144
  - 画面来源：PrintWindow（报告）、clipped 警告：部分超出虚拟桌面
  - OCR 已关闭，未附图（includeImage:false）
- 独立读取该文件：56581 字节，SHA-256 `af6b22e8c43815d915ecc01f2fd18170ff541b2652555e5080afc6f4edfb859a`，PNG 头宽高 273×500，签名正确；Pillow `verify()` 通过，RGB extrema 为 (0,255)/(0,255)/(0,255)（非空白）。见 `07-plugin-capture-meta.json`。归档 `09-live-popup.png` 的哈希相同。
- 没有展示该截图，也没有读取画面文字。

### 3. 快照绑定与候选原生助手复核

- 用 `01-list-before.json` 的同一快照按 `popupTargetBinding` 的规则计算：
  `sha256("2753988\0"+"27444\0"+"Chrome_WidgetWin_1\0"+"\0"+"1953\0"+"114\0"+"626\0"+"1146")`
  = `4115a387973fb43d6b209ae2719abf8a80e80654098231007f8881c8dbc2ccc9`。
  完整输入字段见 `02-binding.json`。
- 以该绑定直接运行候选 `worker\bin\popup.exe capture-bound 2753988 500 27444 <sha256>`：`ok:true`，width 626，height 1146，imageWidth 273，imageHeight 500，dpi 144，origin (1953,114)，source=screen，clipped=true，pngBytes 66607，PNG 签名正确，hasPngBase64=true。见 `03-bound-success.json`。
- 该次是同一目标在几分钟内的另一张成功绑定截图，用来独立确认快照哈希与原生校验一致；与插件路径的 PNG 因取图策略不同而字节不同属正常。

### 4. 目标变化后拒绝

- 对同一已授权窗口 `edgeWin.pressKey('Escape')` → `dispatched:true, effectStatus:'dispatched_unverified'`；等待 500ms 后，`popup.exe list 263752` 的窗口数由 2 变成 1，仅剩 263752，2753988 已不可见。见 `04-list-after-close.json`。
- 使用旧绑定再次运行 `worker\bin\popup.exe capture-bound 2753988 500 27444 4115a387...` → 原样输出：
  `{"ok":false,"error":"popup identity changed before capture","code":"TARGET_CHANGED"}`（84 字符；无 `pngBase64`、无 `pngBase64` 键，无新文件）。见 `05-capture-old-binding.json`、`08-post-reject-check.json`。
- 再次调用候选 `computer_popup {action:"capture", popupWindowId:"2753988", includeImage:true, maxDim:500, ocr:false}` → 「弹窗 2753988 当前不可见，或不属于已授权应用的进程（可能已关闭）。这次观察不能绑定到该弹窗。」；配合 `08-post-reject-check.json`：该 HWND 的截图文件仍只有此前成功的那 1 张，没有新增。

### 5. 复跑的专项自动检查

- `npm run test:popup`：25 passed, 0 failed，退出码 0（见 `06-test-popup.txt`）。其中直接包含「原生绑定：捕获前拒绝错目标、捕获中身份变化丢弃图片、正常结果保持（无桌面访问）」「截图绑定：缺少目标元数据或原生 TARGET_CHANGED 时不保存、不 OCR、不附图」等用例。
- 上一阶段还已有：全量 `npm run check` 74/74、`npm pack --dry-run` 与 `git diff --check` 通过；本轮没有改动源码，没有重复打包。

## 限制（不要误读为已实测）

- 本轮真实目标变化是「菜单关闭、窗口从可见顶层列表消失」，走中了 `TARGET_CHANGED` 的**捕获前**校验。
- 没有在真实窗口上制造「同 HWND 被系统回收后立即复用成另一窗口」或「capture 进行中身份变化」的竞态；这两段由 `npm run test:popup` 的确定性测试覆盖，不能算作本次实机证据。
- `computer_popup` 的整数 HWND 重新调用在目标已关闭时先被它的 `list` 阶段挡住，返回上述不可见提示，不会到达原生 `capture-bound` 的 `TARGET_CHANGED` 分支；`TARGET_CHANGED` 输出来自同候选包的原生助手命令行与 `03-bound-success.json` 同一绑定格式。
- 未发布：只读取本地 package.json、本地 market/index.json 与 npm registry 的 latest 元数据；没有任何发布调用。

## 本目录文件

`01-list-before.json` · `02-binding.json` · `03-bound-success.json` · `04-list-after-close.json` · `05-capture-old-binding.json` · `06-test-popup.txt` · `07-plugin-capture-meta.json` · `08-post-reject-check.json` · `09-live-popup.png` · `10-cleanup.json` · `11-final-state.json` · `README.md`
