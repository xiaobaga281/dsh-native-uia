# 御屏评测（0.10.4 · rc.3 内核）

同机同窗的真实基准：`benchmark/ab-v0104.mjs` 用 PowerShell WinForms 起一个 1360×860 的测试窗口
（英文/中文已知标签、宽间距按钮对、精确匹配干扰项、可切换的 Loading…/SpeedReady 标签），
经 `VisionDaemon` 与 `registerYupingTools` 的真实工具链跑：

- WGC 抓帧：冷启动首帧、warm 1200 / warm 1600、未变帧哈希轮询（`expectedHash`）
- WinRT OCR：1440 / 1600 @ 2×，英文/中文相似度、CJK 是否粘连、同行按钮是否误合并
- 工具链：`computer_parse`、`parse → computer_find` 缓存命中、`computer_annotate`、`annotate → computer_find`、
  `computer_wait(until:text)`、`computer_parse(waitText)`
- 排序：查询「提交」时精确匹配是否排第一

## 数据

| 文件 | 对应版本 | 说明 |
|---|---|---|
| `results/v0104-103.json` | **0.10.3**（HEAD `ff0446e`） | 隔离运行：独立 USERPROFILE + 0.10.3 自带旧 wgc/ocr 二进制 |
| `results/v0104-prefix.json` | 外部模型改进版（修复前） | 隔离运行：0.10.3 + 外部模型改动与二进制，未含 0.10.4 修复 |
| `results/v0104-after.json` | **0.10.4**（rc.2 内核） | 修复+清理+重编译后的结果，rc.3 升级前的对照基线 |
| `results/rc3-baseline.json` | **0.10.4（rc.3 内核）** | 内核升级到 `0.3.0-rc.3` 后的基线，第 1 次 |
| `results/rc3-baseline2.json` | **0.10.4（rc.3 内核）** | 同一工作树连续第 2 次，用于确认时间数据的抖动幅度 |

> 时间数据受机器负载影响，同一场景不同次运行会有 ±10–30% 波动；质量类指标（相似度、cjkExact、buttonSplit、exactFirst、缓存命中）是确定性的。
> 0.10.3 与 0.10.4 是相邻两次顺序运行；外部模型版与 0.10.4 也是相邻两次顺序运行。

### rc.3 内核升级没有带来性能退化

`rc3-baseline*.json` 与 `v0104-after.json` 是同一台机器、同一个测试窗口、同一套增益层代码，
唯一差别是内嵌内核从 rc.2 换成 rc.3。两次顺序运行的结果：

| 指标 | rc.2 基线 | rc.3 第 1 次 | rc.3 第 2 次 |
|---|---|---|---|
| WGC warm1200 中位 | 61 ms | 63 ms | 63 ms |
| OCR 1440 中位 | 341 ms | 333 ms | 333 ms |
| `computer_parse` 单次 | 395 ms | 374 ms | 370 ms |
| `computer_wait(text)` | 1093 ms | 1054 ms | 1060 ms |

时间差异都在上面的波动区间内，两次 rc.3 之间自身也有抖动。质量指标两次完全相同
（`cjkExact` / `buttonSplit` / `exactFirst` 均为 true，英文相似度 0.9071，缓存命中 3 次）。

原因有三点，都可直接核对：rc.2 与 rc.3 的 `axTimeoutMs` / `screenshotTimeoutMs` /
`textEventIntervalMs` / `graceMs` 逐项相同；`kernel/cua-windows/native/` 下的原生二进制与上游
rc.3 逐字节一致（性能敏感层没有改动，见 `kernel/UPSTREAM.md`）；御屏加在 dispatch 路径上的钩子是
纯内存判断，唯一的磁盘 IO 是审计记录（实测 0.271 ms/次，且只对非观察操作触发）。

御屏的速度优势来自增益层自身的缓存与稀疏树策略（`src/ocr-policy.js`、短 TTL 帧缓存、
未变帧只算哈希），这些都不在 `kernel/` 内，升级内核不会触碰。

## 对比图

- `perf-accuracy-stability-compare.png`（HTML 同目录，`make-v0104-chart.mjs` 生成）：外部模型版（修复前）→ 0.10.4（修复后）
- `compare-0103-0104.png`（HTML 同目录，`make-compare-0103-0104.mjs` 生成）：0.10.3 → 0.10.4

## 复现

```powershell
# 1) 0.10.3 基线
$v103 = "$env:TEMP\yp-0103-baseline"
git archive HEAD | tar -x -C $v103     # 需要先创建目录
Copy-Item benchmark\ab-v0104.mjs $v103\benchmark\ab-v0104.mjs -Force
Push-Location $v103; node benchmark\ab-v0104.mjs "$OLDPWD\benchmark\results\v0104-103.json"; Pop-Location

# 2) 当前工作树（rc.3 内核，连跑两次以观察抖动）
node benchmark\ab-v0104.mjs benchmark\results\rc3-baseline.json
node benchmark\ab-v0104.mjs benchmark\results\rc3-baseline2.json

# 3) 重新出图
node benchmark\make-v0104-chart.mjs
node benchmark\make-compare-0103-0104.mjs
```

需要 Windows + 本机预编译的 `wgc.exe`/`ocr.exe`（脚本按模块路径加载当前树的 `src/`，子进程用
`~/.dsh/native-uia/bin` 或仓库 `worker/bin` 下的二进制；运行时二进制需处于 Medium 完整性级别才能抓 WGC）。
