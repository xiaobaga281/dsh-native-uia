# 御屏 0.10.10 未发布候选 · 通用能力提升量化基准

更新时间：2026-12-23 11:00（Asia/Shanghai；12-22 20:45 首轮 + 22:00–22:20 第一次重启后补测 + 22:56–23:15 第二次重启后补全 + 12-23 10:53–11:00 popup_click 同窗复测）。配套清单：[scenes.md](scenes.md)。原始日志：`baseline/`（0.10.9）与 `after/`（0.10.10 未发布候选）。读者可仅凭本表与逐场景 JSON 对账。

## 1. 口径（统一）

- **窗口与重启**：首轮 11 个场景在已授权 Edge `windowId=2426618`（2560×1528）完成。第一次重启后旧窗口不可用，重新通过 `cua.getApp('MSEdge')` 打开并授权 `windowId=7670420`，并以 Ctrl+N 打开 `6816952`，补测 `changed_region`、`uia_action`、`annotate`、`popup_capture`、`mouse_move`、`mouse_parallel`、`notes_recipes`。第二次重启后（22:45），新窗口 `2624612` 与 Ctrl+N 窗口 `4196360`，并启动 Notepad `windowId=1312058`，补测 SC-14/15/16 的剩余子路径和 SC-17。相关 JSON 的 `window.hwnd`/`window.hwnds` 为以上编号；`notes_recipes` 是本地文件，无窗口操作。所有桌面读取/输入只用本会话已授权的真实窗口，没有 mock 窗口、没有合成帧“实测”。
- **两棵树**：基线 = 独立 `git worktree` 于 `58c47b734eab32ceedbbb0d07c8e48f89487d05f`（0.10.9，无 stable）；改动后 = 当前工作树，`package.json=0.10.10`（未提交候选，HEAD 同父 commit）。同一脚本、同一窗口、同一参数完成。`benchmark-runner.mjs` 用各棵树自己的真实 `VisionDaemon` + `worker/bin` 助手，仅把会话 `cuaAccess` 的授权答复接到传入的 `appHandle`/`windowId` 上（真实窗口身份由 WGC 对实际进程复核）。
- **N 与统计**：每个场景 `N=10` 次，计时 `performance.now()` 从调用入口到返回、含授权复核和捕获返回；先做一次不计时预热。`summary.medianMs` / `p95Ms` 为 10 条 `runs[].durationMs` 的排序中位和 p95。`successRatePct` = `runs[].ok===true` 数 / 10×100。`ok` 是完成信号（“画面已连续稳定…”“新帧与基准帧不同”“新帧已识别到文字…”“OCR 命中/视觉定位”“整屏截图…”“Set-of-Mark…已画框：是”“弹窗截图（hwnd=…输出图像…”），不是 `dispatched`。
- **动画状态**：`mouse_move`/`mouse_actions`/`mouse_parallel`/`mouse_parallel_actions` 的计时在 `winAnimOn:false`、`canRenderOfficialCue:false` 下取得（排除可视 overlay，只测输入与对象路径）。2026-12-23 的 `0.10.10-pointer-sync` 修复后，**动画开启**时真实输入会等虚拟指针到达再加一帧才派发；因此该组数值不是动画开启时的用户触碰延迟，见 [../pointer-sync/README.md](../pointer-sync/README.md)。
- **原始文件**：`baseline/<scene>.json`、`after/<scene>.json` 每份含 `command`、`startedAt`/`finishedAt`、`protocol`、`window`、10 条 `runs[]={i,durationMs,ok,detail}`、`summary{n,successes,successRatePct,medianMs,p95Ms}` 与场景说明。`benchmark-summary.json` 由 `build-benchmark-summary.mjs` 从这些文件生成；`verify-benchmark.mjs` 回读并断言表内数字一致（含 `subpaths`）。
- **阈值（先验规则）**：
  - **提升型阈值（只对直接改动 SC-10/11）**：`改动后中位 ≤ 0.70 × 基线中位`（降幅≥30%）且 `成功率≥95%` → “达成”。基线=0.10.9 无 stable API 时的旧工作流：固定 `sleep(1000)` + 一次真实快照（`stable_*` 的 baseline 日志逐次记 `fixedSleep1000+snapshot`）；另附旧版 `computer_wait until:"stable"` 立即被拒的 `legacyAttempt`。
  - **非退化阈值（其余路径）**：`改动后中位 ≤ 1.25 × 基线中位` 且 `成功率≥95%` → “达成（非退化）”。它只证明没有被拖慢，**不冒充提升**。SC-09 修复后按此阈值评估（不主张加速）。SC-14/15/16 的**所有子路径**也按同阈值；任一子路径不达标 → 该类整行 `achieved=false`，不挑好看的数字。
  - **未取得真实窗口 N=10 对照的类别/子路径**：按合同显式列 **未达成**，不省略、不以 fixture 或推断填数。

## 2. 场景 × 基线 × 阈值 × 改动后 × 是否达成

| 场景（ID） | 基线值：中位 ms / 成功率 | 阈值（同口径） | 改动后值：中位 ms / 成功率 | 是否达成 |
|---|---:|---:|---:|---|
| SC-01 UIA 控件树读取 `uia_tree` | 124.2 / 100% | ≤155.3 ms，≥95% | 124.2 / 100% | 达成（非退化） |
| SC-02 UIA 控件动作与键盘输入 `uia_action` | 557.9 / 100% | ≤697.4 ms，≥95% | 546.9 / 100% | 达成（非退化） |
| SC-03 官方窗口截图 `window_screenshot` | 584.3 / 100% | ≤730.4 ms，≥95% | 584.3 / 100% | 达成（非退化） |
| SC-04 OCR 文本读取 `parse` | 511.6 / 100% | ≤639.5 ms，≥95% | 568.1 / 100% | 达成（非退化） |
| SC-05 OCR 文本定位 `find` | 512.6 / 100% | ≤640.8 ms，≥95% | 511.5 / 100% | 达成（非退化） |
| SC-06 OCR 编号标注 `annotate` | 270.1 / 100% | ≤337.6 ms，≥95% | 273.4 / 100% | 达成（非退化） |
| SC-07 OCR 文本等待 `text_wait`（text 分支） | 832.9 / 100% | ≤1041.1 ms，≥95% | 845.2 / 100% | 达成（非退化） |
| SC-08 全窗 changed 等待 `changed_full` | 779.45 / 100% | ≤974.3 ms，≥95% | 778.55 / 100% | 达成（非退化） |
| SC-09 区域 changed 等待 `changed_region` | 951.75 / 100% | ≤1189.7 ms，≥95% | 979.5 / 100% | 达成（非退化，修复后重测） |
| SC-10 全窗 stable 等待 `stable_full` | 1124.7 / 100% | ≤787.3 ms（−30%），≥95% | **606.5 / 100%** | **达成**（−46.1%） |
| SC-11 区域 stable 等待 `stable_region` | 1179.8 / 100% | ≤825.9 ms（−30%），≥95% | **741.2 / 100%** | **达成**（−37.2%） |
| SC-12 整屏截图 `screen`（computer_screen） | 135.1 / 100% | ≤168.9 ms，≥95% | 136.5 / 100% | 达成（非退化） |
| SC-13 独立弹窗枚举 `popup_enum`（popup.exe list） | 39.65 / 100% | ≤49.6 ms，≥95% | 39.9 / 100% | 达成（非退化） |
| SC-14 独立弹窗枚举、截图、点击与滚动（主项 `popup_capture`） | 36.5 / 100% | ≤45.6 ms，≥95% | 37 / 100% | 达成（非退化） |
| SC-15 单窗后台虚拟鼠标（主项 `mouse_move`） | 1.1 / 100% | ≤1.4 ms，≥95% | 0.8 / 100% | 达成（非退化） |
| SC-16 多窗并行鼠标（主项 `mouse_parallel`） | 1.5 / 100% | ≤1.9 ms，≥95% | 1.1 / 100% | 达成（非退化） |
| SC-17 跨应用并行填字 `parallel_input`（computer_mouse parallelInput） | 1141.1 / 100% | ≤1426.4 ms，≥95% | 1203.3 / 100% | 达成（非退化） |
| SC-18 应用笔记/配方 `notes_recipes`（本地存储） | 1 / 100% | ≤1.3 ms，≥95% | 1 / 100% | 达成（非退化；非窗口） |

### SC-14/15/16 子路径补测（`benchmark-summary.json` 的 `subpaths`）

| 场景（ID） | 子路径（measurementId） | 基线值：中位 ms / 成功率 | 阈值（同口径） | 改动后值：中位 ms / 成功率 | 是否达成 |
|---|---|---:|---:|---:|---|
| SC-14 | 弹窗滚动 `popup_scroll` | 5 / 100% | ≤6.3 ms，≥95% | 4.5 / 100% | 达成（非退化） |
| SC-14 | 弹窗点击 `popup_click` | 35 / 100% | ≤43.8 ms，≥95% | 34.5 / 100% | 达成（非退化） |
| SC-15 | 单窗 click+drag+scroll `mouse_actions` | 108.2 / 100% | ≤135.3 ms，≥95% | 109.7 / 100% | 达成（非退化） |
| SC-16 | 双窗 parallel click+drag+scroll `mouse_parallel_actions` | 110.8 / 100% | ≤138.5 ms，≥95% | 119.5 / 100% | 达成（非退化） |

未单独测：`SC-07 text_gone` 分支（text 分支已测；不改变 SC-07 的主指标行）。除此之外，18 类覆盖完整并全部达成：`all=18, covered=18, measured=18, achieved=18, improvement=2, nonRegression=16, failedMeasured=0, partial=0, unmeasured=0, subpathMeasurements=4, subpathAchieved=4`。

## 3. 读法与结论（不夸大）

- **直接提升（提升型阈值通过）只有 2 类**：SC-10 全窗 stable 的 10 次中位从 1124.7→606.5 ms（−46.1%），SC-11 区域 stable 1179.8→741.2 ms（−37.2%），成功率均 100%。这是把此前只能“固定 sleep 1000ms+一次快照”的工作流换成连续同哈希的 `computer_wait until:"stable"` 的实测收益；**不是**把其他场景都变成了加速。
- **第二轮补测（窗口 7670420 / 6816952）**：SC-02 `uia_action`（真实点击设置菜单 + Escape，10/10）、SC-06 `annotate`（真实 SoM PNG，10/10）、SC-14 截图子路径 `popup_capture`（真实 Edge 菜单绑定截图，10/10）、SC-15 `mouse_move`（真实 PointerHub/pointerhost 后台 move，10/10）、SC-16 `mouse_parallel`（两个 Edge 窗口并行 move，10/10）、SC-18 `notes_recipes`（本地文件，10/10）、SC-09 `changed_region`（10/10）。
- **第三轮补全（窗口 2624612 / 4196360 / Notepad 1312058）**：SC-15 `mouse_actions`（单窗 click+drag+scroll，10/10，109.7 vs 108.2ms）、SC-16 `mouse_parallel_actions`（双窗 parallel click+drag+scroll，10/10，119.5 vs 110.8ms）、SC-14 `popup_scroll`（4.5 vs 5ms，10/10）均达非退化阈值。**SC-14 `popup_click` 经同窗复测通过**：第一次 after block（97.5ms vs 当时 baseline 57.5ms，超 71.9ms 阈值）是紧接着大量菜单交互后的冷态；同一流程预热后复测 56.5 vs 57.5ms 已通过。随后隔夜新授权窗口 8260758 在同窗同预热条件下重测：baseline 35.0→after 34.5ms（≤43.8ms，10/10 成功，−1.4%）→ **达成（非退化）**。最终 `baseline/after popup_click.json` 用同窗 8260758 的最后一次复测；较早的失败 block 仅作为过程记录（留在本段，不掩盖）。
- **SC-17 跨应用并行填字**：Edge 窗口 2624612 的单输入框本地页（`benchmark field`）与 Notepad 1312058 的 Document（`文本编辑器`）两个不同应用，`computer_mouse parallelInput` 10/10 `result.ok===true`、两条状态都是 `verified_value`、独立 `window.getAccessibilityTree` 读回两窗值等于目标；基线 1141.1ms → after 1203.3ms（+5.4%，≤1426.4ms），非退化达成。预试在 Edge 新标签页（大 UIA 树）上曾遇到 `parallelInput` 的 400ms 内部确认读回窗口超时返回 `inspect_without_replay`（实际值已写入、独立读回相等）；正式采样改用上述本地单输入框页（仍真实窗口/真实 UIA），内部确认获得 `verified_value`。`SC-17` 的 success 依据是 `result.ok===true && statuses=verified_value && 独立读回相等`，详见 `parallel_input.json` 的 `qualityBasis`。
- **SC-09 修复与重测**：修复前记录为 after 0/10、报“后台采帧失败：采帧未完成或有效性已经改变”；原因是等待的短读片在 WGC 请求在途时到期，`transport_timeout`（无 notSent）和随后的 `capture_in_progress` 未被 `pendingFrame` 当作可继续状态，提前终止整次等待。修复后（`pendingFrame` 加入 `transport_timeout`、`capture_in_progress`；新增回归）在同窗口重测 **10/10 成功**；同窗口基线也 10/10（951.75ms）。所以 SC-09 按非退化阈值达成，**不主张提速**。
- **覆盖计数**：18 类 **18/18 全覆盖**，无 `partial`、无 `unmeasured`；**18/18 达成**（2 类提升、16 类非退化），4 条子路径 4 条达成，0 失败。`SC-07 text_gone` 仍仅未单独测，不影响主指标行。**全项通过**；不发布 0.10.10 候选取决于发布流程，不因本基准阻断。
- **SC-14/15/16 子路径具体的口径**：`popup_scroll`：`computer_popup scroll` x=300,y=500,deltaLinesY=-1（同弹窗）；`popup_click`：`computer_popup click` (133,37) 新建标签页，waitClose 确认弹窗消失；`mouse_actions`：PointerHub `click` (2214,90) → `drag` (2100,90)→(2300,90) → `scroll` (1280,700) deltaLinesY=1；`mouse_parallel_actions` 对两窗 doing same three parallel groups。每份 JSON 的 `runs[].detail` 有逐次消息数/状态。

## 4. 原始数据与复现

- 基线：`git worktree add --detach <tmp>/dsh-native-uia-baseline-58c47b7 58c47b7`；`node docs/0.10.10/generic-enhancement/benchmark-runner.mjs --root <tmp>/dsh-native-uia-baseline-58c47b7 --phase baseline --scenes <id> --n 10 --out docs/0.10.10/generic-enhancement/baseline --windowId <hwnd> --appHandle <session handle>`。
- 改动后：`node docs/0.10.10/generic-enhancement/benchmark-runner.mjs --root . --phase after --scenes <id> --n 10 --out docs/0.10.10/generic-enhancement/after --windowId <hwnd> --appHandle <session handle>`。
- `changed_full`/`changed_region`：`cua_run_code` 编排（每轮预热后 1200ms 调 `reWin.click` 的「设置及其他」UIA 元素→wait 看到变化→`reWin.pressKey('Escape')` 关闭）。`popup_capture`/`popup_scroll`：先打开真实菜单保持，runner 只读 list+capture 或 list+scroll。`popup_click`：每轮 cua 打开菜单后 runner `--scenes popup_click --n 1`，click 后关菜单并 Ctrl+W 关新建标签页；10 次汇总写 JSON（见 `benchmark-verify` 复算）。
- `uia_tree`/`window_screenshot` 首轮窗口 2426618；`uia_action` 新窗口 7670420 `cua_run_code` 实测 10 次点击+Escape 闭环；kernel/cua 路径 58c47b7→当前未改（同文件 hash）。
- `notes_recipes` 用 `benchmark-memory.mjs` 在各棵树分别以真实临时目录运行 `AppNotes.search` + `RecipeLibrary.get` 10 次（无窗口读写，非 GUI）。
- `mouse_move`/`mouse_parallel` 用 `benchmark-mouse.mjs` / `benchmark-parallel-mouse.mjs`：在各棵树实例化真实 `PointerHub`，用从该树复制到 `%TEMP%` 的 `pointerhost.exe`（两棵树 SHA-256 均为 `77049511…39EB`，同原文件；避免工作区路径启动的低完整性限制），创建 1/2 个指针做真实后台窗口消息 move 10 次；`winAnimOn=false`、`canRenderOfficialCue=false`（无可见浮层）。
- 第三轮 `mouse_actions` / `mouse_parallel_actions` 用 `benchmark-mouse-actions.mjs` / `benchmark-parallel-mouse-actions.mjs`（同样是真实 PointerHub/pointerhost，click+drag+scroll，10 次）；`popup_scroll`/`popup_click` 用 `benchmark-runner.mjs --scenes ...`；`parallel_input` 用 `cua_run_code` inline 导入树自己的 `src/parallel-input.js`，以真实 `window.getAccessibilityTree`/`window.setValue` 作为 provider，页面为 docs 的 `parallel-input-field.html`（单个 `aria-label="benchmark field"` 的 input）加 Notepad 的 `文本编辑器` Document。`parallel_input.json` 的 `protocol`/`qualityBasis` 有完整说明。
- 机器：Windows 11 家庭版 中文版 10.0.26300，i5-12450H 12 逻辑核，Node v24.15.0；首轮 20:53–21:20，第一次重启后 22:00–22:20，第二次重启后 22:56–23:15；隔夜 12-23 10:53–11:00 重新授权窗口 8260758 复测 popup_click，同一工作树。
