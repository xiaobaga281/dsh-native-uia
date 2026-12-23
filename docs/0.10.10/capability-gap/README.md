# 御屏操控能力差距盘点（2026-12-23）

**范围**：在本地受控 HTML 页面（`server.mjs`，127.0.0.1:8765）上，用真实已授权 Edge 窗口（windowId=2820972，2560×1528）测 Canvas、iframe、Shadow DOM、虚拟列表、富文本五类页面的操控失败率。候选：0.10.10 未发布工作树；已发布最新：0.10.9（market/index.json）。

**不是全站统计**：这是 5 类 × 10 次/子用例的受控页面盘点，不能代替所有网页。`failureRatePct = (1 - successes / attempts) × 100`，原始每一条在 `attempts.jsonl`，汇总在 `results.json`。

## 方法

- 每个子用例 **N=10** 次；每轮通过地址栏重新载入全新页面并 `GET /api/reset?name=…` 清空页面状态。
- **UIA-first 路径**：`window.getAccessibilityTree({details:true})` 找目标 role/name → 取该次树的 elementId → `window.click(elementId)`；树中找不到目标文字/节点即 `locate` 失败。对 Canvas 的无文本树不做盲点。
- **OCR fallback**：`window.getScreenshot()` → `VisionDaemon.ocrFile(..., upscale:2)` → 文本行的 `cx,cy` → `window.click([cx,cy])`。
- **完成信号**：页面自身在真实点击/输入后 `POST /api/result`；`ok=true` 即成功（再由 `getAccessibilityTree` 文本复核）。`dispatched:true` 不单独算成功。
- 环境：systemInput=false（不做系统光标输入），单 Edge 窗口，Chromium 官方 UIA 树。

## 失败率总表（N=10/格）

| 类别 | 子用例 / 路线 | 成功/尝试 | 失败率 | 失败阶段与实测现象 |
|---|---|---:|---:|---|
| Canvas | `canvas_uia`：UIA 找「提交订单」 | 0/10 | **100%** | locate：UIA 树无「提交订单」文本、无按钮节点（画布内容不是 UI 控件） |
| Canvas | `canvas_ocr`：截图 OCR → 文本中心 → 坐标点击 | 10/10 | **0%** | 成功；OCR 行 `提交订单` cx≈756,cy≈525，点击后页面状态 `click 500,270`、`CANVAS_SUCCESS` |
| iframe（同源） | `iframe_same`：UIA 的 Button「iframe 确认」→ click | 10/10 | **0%** | 成功；子 RootWebArea 在树内，事件回传 origin `http://127.0.0.1:8765` |
| iframe（跨域） | `iframe_cross`：localhost vs 127.0.0.1 跨源 iframe | 10/10 | **0%** | 成功；子 RootWebArea 可见，origin `http://localhost:8765` |
| Shadow DOM（open） | `shadow_open`：open root 的 Button「Shadow 确认」 | 10/10 | **0%** | 成功；树穿透 open shadow root |
| Shadow DOM（closed） | `shadow_closed`：closed mode root 的同一按钮 | 10/10 | **0%** | 成功；Chromium 树同样穿透 closed root（此版本） |
| 虚拟列表 | `vlist_initial`：UIA 找 ListItem「项目 250」 | 0/10 | **100%** | locate：树只有已渲染的 0–8；目标 250 不在 DOM/UIA（页面标题含「项目 250」，但非 ListItem，不能误算命中） |
| 虚拟列表 | `vlist_after_scroll`：初始未中→20×`window.scroll(deltaLinesY=-10)`→重读 | 0/10（终态命中） | **100%** | scroll：20/20 次 scroll 都 `dispatched:true`，但可见项仍 0–8、目标仍未出现；`listActions` 无 Scroll 模式，PageDown/ArrowDown 焦点试也无效 |
| 富文本 | `richtext_type`：UIA Edit「富文本编辑器」→click→Ctrl+End→typeText | 10/10 | **0%** | 成功；文本含 `GAP_RICHTEXT_OK`，原 `<b>已存在的粗体文字</b>` 仍在，页面 `RICHTEXT_SUCCESS` |
| 富文本 | `richtext_setvalue`：UIA Edit→`window.setValue(整段文字)` | 0/10（质量失败） | **100%** | textPresent 10/10 但粗体节点 0/10、页面 input 事件 0；整段 setValue 把富文本抹成纯文本，不能算成功 |

## 类别级结论

- **UIA-first 首次路径**：Canvas、虚拟列表 2/5 类 **100% 失败**；iframe（同/跨源）、Shadow DOM（open/closed）、富文本（typeText）3/5 类成功。**类别级失败率 40%（2/5）**。
- **允许现有 vision fallback 后**：Canvas 由 `computer_parse`/截图 OCR 恢复 10/10，**4/5 类有可用成功路径**；**仅虚拟列表 1/5 类仍 100% 无成功路径（类别级失败率 20%）**。
- **必须另行当质量风险的**：富文本 `window.setValue` 路线 0/10 通过（10/10 都把原有粗体抹掉、不触发 input）；正常 typeText 路线 10/10 成功。不能把「文本出现在树里」当成富文本成功。
- 主要已知洞：**虚拟列表**（目标项不在可访问树 + 后台 `window.scroll` 不生效）；**Canvas 对 UIA 不可见**（必须走 vision OCR 才能 10/10）；**富文本 setValue 不保格式**（必须要求 type/edit 路径）。iframe、Shadow DOM 在当前 Chromium 上没有测到失败，不应列为缺陷。

## 复现与证据

- 页面与状态服务：[server.mjs](<D:/5/新建文件夹/plugins/dsh-native-uia/docs/0.10.10/capability-gap/server.mjs>)（`node docs/0.10.10/capability-gap/server.mjs 8765`，仅 loopback）。
- 汇总：[results.json](<D:/5/新建文件夹/plugins/dsh-native-uia/docs/0.10.10/capability-gap/results.json>)；逐次：[attempts.jsonl](<D:/5/新建文件夹/plugins/dsh-native-uia/docs/0.10.10/capability-gap/attempts.jsonl>)；表格：[summary.csv](<D:/5/新建文件夹/plugins/dsh-native-uia/docs/0.10.10/capability-gap/summary.csv>)。
- 真实窗口：Edge `windowId=2820972`，2560×1528；本会话 `cua.getApp('MSEdge')` 授权；`systemInput=false`。测量日期 2026-12-23 15:00–15:20（Asia/Shanghai）。

## 下一步建议（按失败率与影响排序）

1. **P0 虚拟列表（唯一完全无路的类别，100%）**：给通用滚动+重定位闭环加支持（可用的内层滚动消息/键盘焦点、滚动后重新采集当前已渲染项、目标不在 DOM 时循环“滚动—重读—查找到目标”）；目前 background `window.scroll` 20 次都是 dispatched 但树不变，不能声称能操控虚拟列表。
2. **P1 Canvas（UIA 100% 不可见，但 OCR fallback 10/10 成功）**：把“UIA 找不到时自动走 `computer_parse`/OCR → 坐标点击”的通用 fallback 做成可发现的路，不要只靠人工开 vision。
3. **P1 富文本（setValue 路线 10/10 丢格式）**：把 `window.setValue` 对 contenteditable 标为 destructive text 或禁止；优先走 click→Ctrl+End→typeText，并加“保留 `<b>` 等格式”的完成信号。
4. iframe、Shadow DOM 本轮 0/20 + 0/20 失败，**不投优先**；继续观察其它 Chromium/WebView 版本。

## 局限

- 受控合成页面、N=10、单机版本；反映“这个矩形的这些任务”的失败率，不是所有网页的概率。
- iframe 只测单层同源/跨源；Shadow 只测一个按钮的 open/closed；富文本只测单段落加粗；未覆盖嵌套 iframe、虚拟列表各种框架、复杂富文本、系统输入模式、其它浏览器/WebView 的差异。
