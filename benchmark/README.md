# 御屏速度 A/B 对比（0.9.9 → 优化版）

同一台机器（Windows，2560×1600 单屏）、同一真实窗口、同一脚本顺序跑两个版本：

- **旧版**：`git worktree add --detach <tmp> v0.9.9`（0.9.9 标签，未改动）
- **新版**：当前工作树（未提交的优化改动）

## 结论（大窗口 1400×900，5 轮均值）

| 场景 | 0.9.9 | 优化版 | 变化 |
|---|---:|---:|---:|
| 等待命中 → 紧接 `computer_find` | 548ms（未命中，重抓 1 次 + 重 OCR 1 次） | **0ms（缓存命中，0 重抓 0 重 OCR）** | 5/5 命中 |
| 整屏截图（热，连续第 2/3 次） | 667ms | **122ms** | −82% |
| 整屏截图首次（含冷启动） | 667ms | 695ms | 持平 |
| 整屏截图 + 全屏 OCR（2560） | 1980ms | 250ms | −87%（OCR 2x→1x，行数 19→18） |
| `computer_wait(until=text)` | 1660ms | 1452ms | −13% |
| `computer_parse(waitText)` | 1479ms | 1388ms | −6% |
| `computer_find(fresh:true)` 对照 | 575ms | 535ms | 持平（对照组） |

小窗口（758×379，5 轮均值）：wait 1162→935ms（−20%），find-after-wait 144→0ms，全屏 OCR 2337→417ms。

## 为什么等待类只省了 6–20%

默认轮询 350/250→150ms 确实生效（同样 1.1–1.7s 的等待里，轮询次数从平均 2.7–3.1 次升到 4.0–4.6 次），但真实 WGC 抓帧一轮约 230ms、画面变化只能等到下一轮才被看到，因此**实际缩短量 ≈ 平均等待相位差的一半 × 间隔差**，上限约 200ms。相位扫描（7 个不同变化时刻）均值：waitText 1128→1009ms，waitChanged 947→910ms；受抓帧耗时主导，收益有限但方向稳定。

最大且最稳的收益是「等待命中后的那一次 find」不再重抓重 OCR，以及热整屏截图。

## 全屏 OCR 1x 的精度代价（已在代码注释与图表中标注）

同一张 2560×1600 桌面 PNG，连续 3 次实测：

- upscale 1：约 250ms，18 行，漏掉小字「豆包」
- upscale 2：约 1230ms，19 行，识别出「豆包」
- upscale 3：约 2550ms，18 行（更慢，收益不稳定）

窗口路径（parse/find/wait 1600、find 1440、annotate ≤1600）保持 2x 不变；只有 >1600 的整屏图默认 1x，可在 `computer_screen` 显式传 `upscale: 2` 恢复最高精度。

## 文件

- `ab-real.mjs`：真实工具链 A/B（真实窗口 + 真实 wgc/ocr.exe；通过临时标志文件让窗口文字在指定时刻变化）
- `ab-real-sweep.mjs`：真实工具链 + 7 个变化相位扫描
- `ab-controlled.mjs`：固定 70ms 抓帧 / 110ms OCR 的 stub，隔离工具层差异
- `ab-window.ps1`：临时 WinForms 测试窗口（标签随 `%TEMP%\yp-ab-trigger.flag` 在 Loading…/SpeedReady 间切换）
- `ocr-keywords.mjs`：同一 PNG 在 upscale 1/2/3 下的耗时、行数与关键词命中
- `summarize.mjs`、`make-chart.mjs`：汇总结果并渲染 `speed-compare.png`
- `results/`：所有原始 JSON（每轮耗时、轮询次数、抓帧/OCR 次数）

## 复现

```powershell
# 1) 旧版 worktree
git worktree add --detach "$env:TEMP\yp-ab\old" v0.9.9
# 2) 启动测试窗口，记录输出的 HWND
powershell.exe -NoProfile -ExecutionPolicy Bypass -File benchmark\ab-window.ps1
# 3) 同一 HWND 顺序跑两个版本
node benchmark\ab-real.mjs "$env:TEMP\yp-ab\old" benchmark\results\real-big-old.json <HWND>
node benchmark\ab-real.mjs . benchmark\results\real-big-new.json <HWND>
node benchmark\summarize.mjs
```

## 0.10.0 最终对比（0.9.9 → 当前工作树）

`final-compare.png`（源稿 `final-compare.html`，生成脚本 `make-final-chart.mjs`）是 0.10.0 改动完成后的**重新测量**，不是上表的旧数据：

- 同一台机器、同一真实窗口（HWND 4523930，1400×900），`v0.9.9` worktree 与当前工作树顺序跑 `ab-real.mjs`、`ab-real-sweep.mjs`；
- 原始数据：`results/final-real-old.json`、`final-real-new.json`、`final-sweep-old.json`、`final-sweep-new.json`、`final-summary.json`；
- 图里同时给出质量闸门：WGC 默认 legacy 与 0.9.9 逐字节一致、OCR 窗口档默认仍走 GDI、整屏档 WinRT 缩放 1495→460ms（+0.02 相似度）。

复现：

```powershell
git worktree add --detach "$env:TEMP\yp-ab-final\old" v0.9.9
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\yp-ab-window-big.ps1"   # 记录 HWND
node benchmark\ab-real.mjs "$env:TEMP\yp-ab-final\old" benchmark\results\final-real-old.json <HWND>
node benchmark\ab-real.mjs . benchmark\results\final-real-new.json <HWND>
node benchmark\ab-real-sweep.mjs "$env:TEMP\yp-ab-final\old" benchmark\results\final-sweep-old.json <HWND>
node benchmark\ab-real-sweep.mjs . benchmark\results\final-sweep-new.json <HWND>
node benchmark\make-final-chart.mjs
```
