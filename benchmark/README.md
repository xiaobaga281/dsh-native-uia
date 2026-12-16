# 御屏评测（0.10.4）

同机同窗的真实基准：`benchmark/ab-v0104.mjs` 用 PowerShell WinForms 起一个 1360×860 的测试窗口
（英文/中文已知标签、宽间距按钮对、精确匹配干扰项、可切换的 Loading…/SpeedReady 标签），
经 `VisionDaemon` 与 `registerYupingTools` 的真实工具链跑：

- WGC 抓帧：冷启动首帧、warm 1200 / warm 1600、未变帧哈希轮询（`expectedHash`）
- WinRT OCR：1440 / 1600 @ 2×，英文/中文相似度、CJK 是否粘连、同行按钮是否误合并
- 工具链：`computer_parse`、`parse → computer_find` 缓存命中、`computer_annotate`、`annotate → computer_find`、
  `computer_wait(until:text)`、`computer_parse(waitText)`
- 排序：查询「提交」时精确匹配是否排第一

## 三套数据

| 文件 | 对应版本 | 说明 |
|---|---|---|
| `results/v0104-103.json` | **0.10.3**（HEAD `ff0446e`） | 隔离运行：独立 USERPROFILE + 0.10.3 自带旧 wgc/ocr 二进制 |
| `results/v0104-prefix.json` | 外部模型改进版（修复前） | 隔离运行：0.10.3 + 外部模型改动与二进制，未含 0.10.4 修复 |
| `results/v0104-after.json` | **0.10.4**（当前工作树） | 本次修复+清理+重编译后的最终结果 |

> 时间数据受机器负载影响，同一场景不同次运行会有 ±10–30% 波动；质量类指标（相似度、cjkExact、buttonSplit、exactFirst、缓存命中）是确定性的。
> 0.10.3 与 0.10.4 是相邻两次顺序运行；外部模型版与 0.10.4 也是相邻两次顺序运行。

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

# 2) 当前工作树
node benchmark\ab-v0104.mjs benchmark\results\v0104-after.json

# 3) 重新出图
node benchmark\make-v0104-chart.mjs
node benchmark\make-compare-0103-0104.mjs
```

需要 Windows + 本机预编译的 `wgc.exe`/`ocr.exe`（脚本按模块路径加载当前树的 `src/`，子进程用
`~/.dsh/native-uia/bin` 或仓库 `worker/bin` 下的二进制；运行时二进制需处于 Medium 完整性级别才能抓 WGC）。
