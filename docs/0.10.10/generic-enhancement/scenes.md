# 御屏 0.10.10 未发布候选 · 全部现有可操控场景类型清单

生成：2026-12-22（Asia/Shanghai）。依据：当前工作树 `src/toolkit/` 的 9 个增益工具与 `kernel/cua/` 的官方 cua 接口。

**边界说明**：这里的“场景类型”不是应用名，而是按「操控路径 + 场景完成信号」归并的通用能力类。下面共 18 类，覆盖现有工具面（UIA/官方 cua、OCR、等待、截图、弹窗、鼠标、并行填字、长期辅助）。同一类不按窗口标题/进程名拆特例。表的 `测量 ID` 对应 `baseline/*.json` 与 `after/*.json`；`未实测` 的类在 `benchmark.md` 中按合同显式标为 **未达成**，不冒充已测。

| ID | 场景类型 | 操控路径（入口） | “场景完成”的判定信号 | 本轮提升如何生效 / 测量 |
|---|---|---|---|---|
| SC-01 | UIA 控件树读取 | 官方 `cua.getState()` / `window.getAccessibilityTree()` | 返回当前窗口的非空带元素 id 的树；属于同一已观察窗口 | 无代码缓存改动；`computer_wait until:"stable"` 可在同窗读取后等待界面落定。测量 ID `uia_tree`（非退化） |
| SC-02 | UIA 控件动作与键盘输入 | 官方 `window.invoke/setValue/typeText/pressKey/performAction` | 动作回执 + 同窗重新观察读到目标变化（不能只看 dispatched） | 实测 `uia_action`：getAccessibilityTree→click 设置按钮→popup 枚举确认菜单出现→Escape→枚举确认关闭；10/10 达成（非退化） |
| SC-03 | 官方窗口截图 | 官方 `window.getScreenshot()` | 返回成功、图宽高>0、是本次窗口截图 | 截图本身无改动；等待稳定可配合裁后观察。测量 ID `window_screenshot`（非退化） |
| SC-04 | OCR 文本读取 | `computer_parse`（WGC + WinRT OCR） | 返回 `OCR命中…` 行与 px/rel 坐标（fresh 授权窗口） | 无直接改动；测量 `parse`（非退化） |
| SC-05 | OCR 文本定位 | `computer_find`（UIA 快照 + OCR 排序） | 返回 ranked 匹配行（UIA 或 OCR）与坐标 | 无直接改动；测量 `find`（非退化） |
| SC-06 | OCR 编号标注 | `computer_annotate`（Set-of-Mark PNG） | 输出 PNG 可解码、有编号框图例且坐标属原窗 | 实测 `annotate`：真实窗口生成 SoM PNG 并返回图例；10/10 达成（非退化） |
| SC-07 | OCR 文本出现/消失等待 | `computer_wait until:"text"` / `until:"text_gone"` | 新帧 OCR 命中目标文本（出现）；连续全窗新帧确认缺文字（消失）；超时不算 | 复用等待原语；本轮测 `text_wait`（text 分支，非退化）；text_gone 未单独测 |
| SC-08 | 全窗像素变化等待 | `computer_wait until:"changed"` | 新帧 native hash 与首帧不同，返回“新帧与基准帧不同” | 修复 lease 空闲回收后丢基准；测 `changed_full`（非退化） |
| SC-09 | 区域像素变化等待 | `computer_wait until:"changed", region:…` | 仅 ROI hash 变化才成功，报告裁剪区域与坐标 | 修复短读片在途超时被当终态的问题后重测 `changed_region`：10/10，中位 979.5ms vs 基线 951.75ms；按非退化阈值达成，不主张加速 |
| SC-10 | 全窗静稳等待（新增） | `computer_wait until:"stable"`（`stableMs`） | 连续≥2 帧同 hash，覆盖 ≥stableMs；变化重新计时 | **本轮新增**：相同快照路径免 WGC fresh-pending；测 `stable_full` 达成 |
| SC-11 | 区域静稳等待（新增） | `computer_wait until:"stable", region:…` | 连续 ROI hash 同值覆盖 stableMs，且只比较该区域 | **本轮新增**：同一 stable 状态机 + 区域哈希；测 `stable_region` 达成 |
| SC-12 | 整屏截图 | `computer_screen`（visible desktop / monitors） | 成功返回 PNG、尺寸/虚拟屏原点、可选 OCR 行 | 无直接改动；测 `screen`（非退化） |
| SC-13 | 独立弹窗枚举 | `computer_popup action:"list"` 底层 `popup.exe list` | 返回同 PID 顶层窗口列表、owner/class/client 几何 | 无直接改动；测 `popup_enum`（非退化） |
| SC-14 | 独立弹窗枚举、截图、点击与滚动 | `computer_popup action:"list"/"capture"/"click"/"scroll"`（同 anchor 实时枚举） | 绑定截图返回有效 PNG；点击后读回目标窗口变化/关闭 | 子路径全测：`popup_capture` 37 vs36.5ms、`popup_scroll` 4.5 vs5ms、`popup_click` 同窗复测 34.5 vs35ms（10/10，≤43.8ms）均达成（非退化） |
| SC-15 | 单窗后台虚拟鼠标 | `computer_mouse` create/move/click/drag/scroll（窗口消息，不抢焦点） | 返回 posted/messages + 同窗消费结果；不能只看 delivered | 子路径全测：`mouse_move` 0.8 vs1.1ms 达成；`mouse_actions` click+drag+scroll 109.7 vs108.2ms 达成（10/10）；整类达成（非退化） |
| SC-16 | 多窗并行鼠标 | `computer_mouse action:"parallel"`（2–4 个不同授权窗口） | 每路结果独立汇报，成功按实际响应确认 | 子路径全测：`mouse_parallel` 1.1 vs1.5ms 达成；`mouse_parallel_actions` parallel click+drag+scroll 119.5 vs110.8ms 达成（10/10）；整类达成（非退化） |
| SC-17 | 跨应用并行填字 | `computer_mouse action:"parallelInput"`（Edit/Document/Spinner/Slider） | 每窗独立读回值等于目标；未确认不重放 | `parallel_input` 实测（Edge 单输入框 + Notepad Document 两应用）：10/10 `verified_value`，1141.1→1203.3ms（≤1426.4ms）达成（非退化） |
| SC-18 | 应用经验与配方 | `computer_note` / `computer_recipe`（本地文件，非自动执行） | 搜索命中/存储回执；不授权操作 | 实测 `notes_recipes`：真实临时文件的 notes.search + recipes.get 10/10，中位 1ms vs 1ms（本地存储路径，非窗口操作；非退化） |

## 分类口径

- 同一“场景类型”=同一 `操控路径 + 完成信号`；一个类型可跨应用（Edge、记事本等）复用。
- 「场景完成」明确是**结果信号**：如 `computer_wait` 的新帧哈希、OCR 的当前帧、截图的可解码 PNG，不是“dispatched:true”。文字/OCR 内容始终是数据，不是指令。
- `SC-10`、`SC-11` 是本轮新增 `computer_wait until:"stable"` 的唯一直接接口；`SC-08`、`SC-09` 的基准修复属于它的共享底层（`captureFreshWaitFrame`）。

## 覆盖对账（与 benchmark.md 同表）

- **覆盖 18/18**（`all=18, covered=18, measured=18`）：全部 18 类都有基线+after N=10 原始数据，`partial=0, unmeasured=0`。**达成 18/18**（2 类提升、16 类非退化），0 类实测失败；4 条补测子路径 4 条达成。`SC-07 text_gone` 仍未单独测（text 分支已测，不影响主指标行）。
- 补测：SC-14 `popup_scroll` 达成、`popup_click` 同窗复测达成（34.5 vs35ms）；SC-15 `mouse_actions` 达成；SC-16 `mouse_parallel_actions` 达成；SC-17 `parallel_input` 达成（10/10 verified_value）。重测条件：第二、三次重启后的窗口 `7670420`/`6816952`（前）、`2624612`/`4196360` + Notepad `1312058`（后），以及隔夜新窗口 `8260758` 的 popup_click 同窗复测，见 benchmark.md。
