# 御屏 0.10.10 未发布候选 · 通用等待能力提升验收

日期：2026-12-22（Asia/Shanghai）
范围：`computer_wait` 的通用静稳等待与相关等待可靠性；不新增工具、不发布、无应用专用分支。

补充（2026-12-23）：虚拟指针与真实输入的到站同步见 [0.10.10-pointer-sync/README.md](../pointer-sync/README.md)；`mouse_move`/`mouse_actions` 的计时结果是在 `winAnimOn:false` 下取得，动画开启时的真实用户延迟按该文说明另计。`invoke` 回执与 cua API / PTC 类型说明见 [0.10.10-invoke-api-clarity/README.md](../invoke-api-clarity/README.md)（新增回归后全量 verify 为 76 项通过）；共享 PTC `run_code` 上下文与 Promise 说明见 [0.10.10-run-code-context/README.md](../run-code-context/README.md)（全量 verify 为 77 项通过）。

## 结果摘要

本轮把「操作后等界面落定」做成 `computer_wait` 现有工具的通用能力：不新增工具，只扩展 1 个 `until` 枚举值 `stable` 与 1 个可选整数 `stableMs`。同时修复两条会让已有 `changed` 等待误超时的通用可靠性问题。

### 1. 新增 `computer_wait({until:"stable", stableMs})`

- 用法：`until:"stable"`，可选 `stableMs`（100–5000ms，默认 500，必须小于 `timeoutMs`，默认总时限 8000）。
- 语义：首次新鲜帧建立同哈希基准；之后每帧都必须与基准同哈希并连续覆盖 `stableMs`，且至少两帧；任一帧哈希变了就重置计时。支持现有 `region`（只比较该区域）和全窗。
- 成功结果明确写「画面已连续稳定 …ms（连续 N 帧同哈希）… 画面稳定不代表业务操作成功」；超时明确写「超时…不证明画面稳定」，缺帧/撤权不能成功（沿用 runVisionWait 的 commit 前授权复核）。
- 实现：`src/toolkit/ocr-tools.js` 的 `computer_wait` 校验、poll 选择、onStep/onTimeout 分支和 `captureStableSample`。原因：真实窗口探针显示 strict WGC lease 只发“新合成帧”，静止画面会一直 `fresh_pending` 到超时；stable 改用已授权快照 `vision.captureWindow` 的 native hash 快路（实测 3ms unchanged）并在 region 时走 `hashWindowRegion`。每次仍经 `runVisionWait` 的授权复核与 commit 校验，不调用 OCR。

### 2. 修复 `changed` 的 WGC 租约空闲回收后丢基准

- 原问题：`intervalMs` 允许到 5000ms，而 WGC strict 租约约 3 秒空闲回收；下轮返回 `window_changed` 后要求重新协商。旧逻辑把 `state.baseline`/`state.roiHash` 随租约状态清空，下一帧即使已变也会被当成新基准，最终「等待超时」漏报（全窗与 region 均如此，已在内存 fixture 复现过旧行为）。
- 修复：`computer_wait` 的 `changed` 比较锚改存于整次等待调用的闭包变量 `changeBaseline`，不随 lease generation 清除；同一次调用内 recapture 的新帧仍与首帧比较。`stable` 使用同样的调用级锚。
- 文件：`src/toolkit/ocr-tools.js`（`changeBaseline`/`stableHash` 状态与 changed/region 分支）。

### 3. 修复 WGC 单 FIFO 排队未发送超时被当作终态

- 原问题：WGC 守卫是单 FIFO；另一窗口的 `computer_parse/find` 或写后预取占用时，`computer_wait` 的单次排队超时（`LINE_TIMEOUT, notSent:true`）会被 `captureWindowFresh` 记为 `transport_timeout`，随后 `waitError` 当作终止性捕获失败，马上返回，浪费外层 `timeoutMs`。
- 修复：`src/vision-daemon.js` 在调用失败对象上保留 `notSent:true` 标记（不改变既有 `transport_timeout` 错误码）；`src/toolkit/ocr-tools.js` 的 `captureFreshWaitFrame` 对 `transport_timeout && notSent` 返回内部可重试 `queue_timeout`，`pendingFrame` 继续在外层 deadline 内轮询，不重放已发送动作。
- 只对确实未发送的排队超时重试；已发送的传输超时/未知状态不重试。

## 测试与上下文字段

- `node scripts/vision-deadline.test.mjs`：通过；相对 `58c47b7` 该测试文件 +111/-1 行：stable 的连续跨度/变化重置/持续变化超时/区域/`stableMs<timeoutMs` 校验，changed 全窗与 region 的租约回收基准保持，排队未发送超时重试，以及单次短读片在途到期（`transport_timeout`/`capture_in_progress`）重试。实际连跑 3 次均 exit 0，耗时 5057/4974/4963ms，见 `vision-deadline-3runs.txt`。
- `node scripts/vision-daemon.test.mjs`：全部 39 项通过。
- `node scripts/wgc-try-fifo.test.mjs`：PASS（既有 FIFO / 超时 / 不降级断言全过）。
- `DSH_UIA_QA_ASAR=D:\DSH\resources\app.asar node scripts/verify.mjs`：2026-12-23 指针同步修复后 **75 项通过，0 项失败**（此前为 74/74；新增 pointer-host 到站同步回归），见 `verify-after.txt`。`node scripts/pointer-host.test.mjs`：179 项断言通过；`node scripts/pointer-e2e.test.mjs`：13 步通过；`node scripts/pointer-hub.test.mjs`：85 passed。详见 [../pointer-sync/README.md](../pointer-sync/README.md)。
- `node scripts/token-budget.test.mjs`：PASS；模型注入提示已由中文统一为英文（仅语言变化）。full utf16=2043、utf8=2043；parallel=2401/2405；noBatches=1993/1993；noPointer=1780/1780；findOnly=857/857；`computer-use.md` utf16=6296、utf8=6306。UTF-8 字节上限沿用原基线且全部满足；UTF-16 因英文字符数增加而重定基线（full 2100/parallel 2500/noBatches 2000/noPointer 1800/findOnly 900）。新增断言：5 组注入提示与 skill 文本不得含 CJK。工具/参数说明 112 条，utf8 5089，最大单条 209；工具数仍 9 个（不新增）。见 `token-budget-after.txt`。
- `npm pack --dry-run --json`（临时 npm 缓存）：name=dsh-native-uia，version=0.10.10，files=280，size=3361277，unpackedSize=8991356；包含更新后的 ocr-tools.js、vision-daemon.js、vision-deadline.test.mjs，docs 不进入包，见 `pack-preview.txt`。
- `git diff --check`：exit 0。

## 真实/模拟边界（2026-12-22 第三轮补全后更新）

- **机制回归**（上列 vision-deadline 等）仍是内存 fixture / 合成数据，只证明状态机与边界，不是速度数值，也不能单独算实机。
- **量化实测**见 [benchmark.md](benchmark.md) 与 [scenes.md](scenes.md)：0.10.9 `58c47b7` 独立 git worktree 作基线，当前 0.10.10 候选作改动后，同脚本 N=10，`baseline/`/`after/` 每场景原始 JSON 落盘。首轮窗口 hwnd=2426618；第一次重启后 7670420/6816952 补测；第二次重启后 2624612/4196360 与 Notepad 1312058 补全 SC-14/15/16 的 click/scroll/drag 子路径和 SC-17 `parallel_input`；随后新窗口 8260758 对 popup_click 同窗同预热复测（34.5 vs 35.0ms）。实测 `stable_full` 1124.7→606.5ms（−46.1%）、`stable_region` 1179.8→741.2ms（−37.2%），达 ≤0.70×基线提升阈值；`changed_region` 修复短读片超时/租约在途被误判终态后 10/10 成功（基线 951.75ms、after 979.5ms，非退化阈值达成，不主张加速）。**覆盖 18/18**（无 partial、无 unmeasured）、**达成 18/18**（2 提升、16 非退化；0 failed）；4 条子路径 4 条达成：`mouse_actions` 109.7 vs108.2、`mouse_parallel_actions` 119.5 vs110.8、`popup_scroll` 4.5 vs5、`popup_click` 34.5 vs35。`SC-17 parallel_input` 10/10 `verified_value`（1203.3 vs1141.1ms，非退化）。`SC-07 text_gone` 未单独测。
- 未实现/未验证的候选（后续再看）：`computer_wait`/`computer_parse` 的 `match:"exact"`、`computer_find` offset、`computer_annotate` region、`computer_mouse` drag modifiers、relative 坐标。工具面克制原则下本轮只做等待类核心增强；不发布、未改动任何原生二进制或安全语义。

## 文件摘要

- 代码：`src/toolkit/ocr-tools.js`（`until` 校验、stable 分支、基线闭包、queue_timeout / transport_timeout / capture_in_progress 重试）；`src/vision-daemon.js`（`notSent` 标记）。
- 测试：`scripts/vision-deadline.test.mjs`（新增 stable 等用例）。
- 文档：`README.md` 的 0.10.10 候选改动与核心能力；`kernel/cua/assets/computer-use.md` 的 `computer_wait` 说明。
- 本目录：`README.md`、`prompt-language.md`、`token-budget-after.txt`、`verify-after.txt`、`vision-deadline-3runs.txt`、`pack-preview.txt`、`scenes.md`、`benchmark.md`、`benchmark-summary.json`、`benchmark-consistency.txt`、`benchmark-runner.mjs`、`benchmark-memory.mjs`、`benchmark-mouse.mjs`、`benchmark-parallel-mouse.mjs`、`benchmark-mouse-actions.mjs`、`benchmark-parallel-mouse-actions.mjs`、`parallel-input-field.html`、`build-benchmark-summary.mjs`、`verify-benchmark.mjs`、`baseline/*.json`、`after/*.json`。
