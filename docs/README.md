# 御屏文档索引

本目录保存 0.10.10 版本的源码工作树验收与问题记录，按主题放在 `0.10.10/` 下。文档中的窗口句柄、路径、耗时与结果只代表各自记录的时间点；自动测试、模拟 fixture 与实机证据在原文中分开标注。

## 按主题查阅

| 入口 | 内容 |
| --- | --- |
| [capability-gap](0.10.10/capability-gap/README.md) | 五类网页控件操控差距盘点、原始 attempts/results 与受控页面服务 |
| [capability-gap-acceptance](0.10.10/capability-gap-acceptance/README.md) | 三条能力路线的独立验收；最终见 [FOREGROUND.md](0.10.10/capability-gap-acceptance/FOREGROUND.md) |
| [generic-enhancement](0.10.10/generic-enhancement/README.md) | 通用等待能力（`stable`）验收；量化结果见 [benchmark.md](0.10.10/generic-enhancement/benchmark.md) 与 [scenes.md](0.10.10/generic-enhancement/scenes.md) |
| [pointer-timing-acceptance](0.10.10/pointer-timing-acceptance/README.md) | 虚拟指针时序同机证据；当前见 [latency.md](0.10.10/pointer-timing-acceptance/latency.md)，前一版见 [landing.md](0.10.10/pointer-timing-acceptance/landing.md) |
| [pointer-sync](0.10.10/pointer-sync/README.md) | 虚拟指针与真实输入到站同步 |
| [popup-live](0.10.10/popup-live/README.md) | 真实 Edge 弹窗绑定截图实机验收 |
| [invoke-api-clarity](0.10.10/invoke-api-clarity/README.md) | `invoke` 回执澄清与 cua API / PTC 类型说明 |
| [run-code-context](0.10.10/run-code-context/README.md) | 共享 PTC `run_code` 的 cua 初始化与 Promise 说明 |

## 文件约定

- `README.md` 是每个主题的入口；同目录的 `*.json`、`*.jsonl`、`*.txt`、`*.html`、`*.png` 是对应证据，`*.mjs` 是夹具或校验脚本。
- 各目录的 `verify-after.txt` 是当轮工作树的输出快照；全量验收入口仍以根目录 `npm run check` 为准。
- 本目录不保留 `_tmp` 临时截图。基准 JSON 中仍可能记录生成时的 `_tmp` 路径，那只是当轮原始输出字段，不是需要重新创建的文档。
- 本目录不进入 npm 发布包（`package.json` 的 `files` 白名单不含 `docs`）；对外说明见根目录 [README](../README.md)。

返回：[项目 README](../README.md) · [项目标准](../PROJECT.md) · [操控说明](../kernel/cua/assets/computer-use.md) · [内核差异](../kernel/UPSTREAM.md) · [脚本索引](../scripts/README.md)
