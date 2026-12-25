# 脚本索引

`scripts/` 放御屏的验收、测试、安装与夹具。统一入口在根目录：`npm run check` → `node scripts/verify.mjs`。脚本默认从仓库根目录运行；部分需要 Windows、真实桌面授权，或把 `DSH_UIA_QA_ASAR` 指向 DSH 0.3.0-rc.4 / 0.4.0-alpha.1 的 `app.asar`。

## 主要入口

| 脚本 | 用途 |
| --- | --- |
| `verify.mjs` | 全量验收闸门（`npm run check`）；含官方助手退役覆盖字段的部署回归 |
| `install.mjs` | 插件安装、卸载与状态（`npm run install-plugin` / `uninstall-plugin` / `status`） |
| `test-real-machine.mjs` | 需要真实桌面与显式授权的实机检查（`npm run test:live`） |
| `smoke-kernel.mjs` | 内核快速冒烟（`npm run smoke:kernel`） |
| `regression-guard.mjs`、`check-lease.mjs` | 回归守卫与租约检查（`npm run test:guard` / `test:lease`） |

## 其余文件

- 核心、宿主与内核：`*-rc4.test.mjs`、`host-compat.test.mjs`、`cua-helper-stage.test.mjs`、`cua-runtime-decision.test.mjs`、`scene-*.test.mjs`、`install-uninstall.test.mjs`、`worker-shutdown-budget.test.mjs`（退出时子进程关闭预算、并发关闭请求合并与不重复拉起回归）。
- 详情页 UI：`capture-exclude.test.mjs` 使用实际客户端组件加合成宿主连接，验证保护/异常与配置、配方笔记入口和按需订阅切换，不读取用户正文。
- 纯视觉状态及外观：`border-relay.test.mjs`、`silk-return.test.mjs`（正常末窗、静态接续、晚回执、急停、减动效与重建的视觉-only交接）、`silk-runtime.test.mjs`、`capsule-appearance.test.mjs`、`silk-motion.test.ps1`（Windows/WPF 离屏连续形变、几何与颜色验证）、`signature-motion.test.ps1`（真实字形、四 DPI 与双主题、关闭/早停/减动效）；私有运行清单及两项目锁/实际DLL产品版本；不创建目标窗口或执行输入）。
- 内核传输：`native-client.test.mjs` 用纯 Node 内存流验证单一 `NativeClient` 的详细底层传输错误与 `wire` / `assertDispatch` 回执钩子。
- 输入、指针与并发：`parallel-input*.test.mjs`、`pointer-*.test.mjs`、`window-grant.test.mjs`、`protection-scope.test.mjs`、`dispatch-safety.test.mjs`。
- 共享 JSON 行传输：`line-process.test.mjs`（UTF-8、长响应分片、行序/重入、代际与缓冲旧边界；不启动真实输入窗口）。
- 观察、等待与截图：`vision-*.test.mjs`、`hash-wait.test.mjs`、`wait-region-private.test.mjs`、`image-return.test.mjs`、`observation-output.test.mjs`、`wgc-*.test.mjs`。
- 弹窗、编辑与列表：`popup.test.mjs`、`rich-edit.test.mjs`、`virtual-list.test.mjs`、`virtual-list-edge-correction.test.mjs`（自适应 native 露边动作与观察身份负控）、`selection-outcome.test.mjs`（现有选择动作和合成业务回执）、`virtual-list-selection-observation.test.mjs`（同一稳定列表观察的明确选择状态、无额外派发及缺失字段兼容）。
- 提示词与成本：`token-budget.test.mjs`、`token-prompt-memory.test.mjs`、`perf-metrics.test.mjs`、`audit-log.test.mjs`。
- 原生 helper 源与夹具：`*.test.cs`、`*.test.ps1`、`pointer-host-window.ps1`、`pointer-layer-private.py`、`run-pointer-isolated.py`、`tool-catalog-fixture.mjs`、`cua-helper-manifest.mjs`。

开发仓库（非 npm 分发）另有[官方 DPI 历史根因证据](../docs/1.0.0/general-capability-plan-20261225/native-dpi/README.md)与 [WinForms 接收夹具](../docs/1.0.0/general-capability-plan-20261225/dpi-fixture/README.md)：从根目录执行 `node --test docs/1.0.0/general-capability-plan-20261225/dpi-fixture/check-receiver.test.mjs`；人工日志正负对照不等于实机，真实窗口流程需单独获准。夹具不属于安装包运行依赖，不隐式并入安装包门禁。无焦点/独立 COM 实验及原生补丁候选的旧运行脚本已退役删除。

`*.test.mjs` 多数可用 `node scripts/<文件名>` 单独运行；依赖 Windows 原生 helper、真实窗口或本机 rc.4 / 0.4.0-alpha.1 安装包的用例，按文件头说明和 `DSH_UIA_QA_ASAR` 环境要求执行。当前候选的版本与验收见 [1.0.0 记录](../docs/1.0.0/README.md)；历史各轮按[文档索引](../docs/README.md)查阅。
