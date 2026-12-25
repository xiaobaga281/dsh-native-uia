# 御屏 1.0.0 · 发布记录

> 2026-12-25：1.0.0 已通过 GitHub Release 正式发布（`v1.0.0`，附 `dsh-native-uia-1.0.0.tgz`）；npm 暂未发布，市场清单以固定 Git 提交作为安装来源。以下保留发布前整理轮的验收与证据记录。

当前 `package.json` 版本为 1.0.0。行为以[项目 README](../../README.md)、[CHANGELOG](../../CHANGELOG.md)、[项目标准](../../PROJECT.md)和生产源码为准。

## 发布资料

| 主题 | 入口 |
| --- | --- |
| 通用选择、露边项与浮层 | [selection-edge-20261224](selection-edge-20261224/README.md) |
| 状态视觉与连续轮廓 | [capsule-morph-signature](capsule-morph-signature/README.md) |
| 正常末窗回流与顶部脱壳 | [status-return-20261224](status-return-20261224/README.md) |
| 通用能力续轮 | [generic-control-20261224](generic-control-20261224/README.md) |
| 通用能力增强计划与 DPI 证据 | [general-capability-plan-20261225](general-capability-plan-20261225/README.md) |
| 后续实机维护基线 | [next-capability-baseline.md](next-capability-baseline.md) |

完整目录见[文档索引](../README.md)。旧版本目录、旧设计原型和旧海报已删除，不再作为当前实现或验收依据。

## 版本与市场

2026-12-25 1.0.0 通过 GitHub Release 正式发布；npm 仍停在 0.10.9，暂未发布 1.0.0。市场清单记录真实发布时间，并以 `source.type=git` 固定到发布代码提交；0.10.10 的 GitHub 来源条目保留，旧 npm 预备记录不再保留。

`screenshots.json` 当前没有截图条目；旧阶段海报已删除。

## 验证

- 当前工作树在 DSH 0.4.0-alpha.1 安装包上的完整离线门禁：**86/86 项通过，0 项失败；227 个 JS/MJS 语法检查通过**。未进行真实桌面输入，未安装、发布或重启日常 DSH。
- 各主题的详细证据、离线/模拟/受控实机边界见上方入口；旧结果不代表当前状态。
