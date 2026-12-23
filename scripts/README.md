# 脚本索引

`scripts/` 放御屏的验收、测试、安装与夹具。统一入口在根目录：`npm run check` → `node scripts/verify.mjs`。脚本默认从仓库根目录运行；部分需要 Windows、真实桌面授权，或把 `DSH_UIA_QA_ASAR` 指向 DSH 0.3.0-rc.4 的 `app.asar`。

## 主要入口

| 脚本 | 用途 |
| --- | --- |
| `verify.mjs` | 全量验收闸门（`npm run check`） |
| `install.mjs` | 插件安装、卸载与状态（`npm run install-plugin` / `uninstall-plugin` / `status`） |
| `test-real-machine.mjs` | 需要真实桌面与显式授权的实机检查（`npm run test:live`） |
| `smoke-kernel.mjs` | 内核快速冒烟（`npm run smoke:kernel`） |
| `regression-guard.mjs`、`check-lease.mjs` | 回归守卫与租约检查（`npm run test:guard` / `test:lease`） |

## 其余文件

- 核心、宿主与内核：`*-rc4.test.mjs`、`host-compat.test.mjs`、`cua-helper-stage.test.mjs`、`cua-runtime-decision.test.mjs`、`scene-*.test.mjs`、`install-uninstall.test.mjs`。
- 输入、指针与并发：`parallel-input*.test.mjs`、`pointer-*.test.mjs`、`border-relay.test.mjs`、`window-grant.test.mjs`、`protection-scope.test.mjs`、`dispatch-safety.test.mjs`。
- 观察、等待与截图：`vision-*.test.mjs`、`hash-wait.test.mjs`、`wait-region-private.test.mjs`、`image-return.test.mjs`、`observation-output.test.mjs`、`wgc-*.test.mjs`、`capture-exclude.test.mjs`。
- 弹窗、编辑与列表：`popup.test.mjs`、`rich-edit.test.mjs`、`virtual-list.test.mjs`。
- 提示词与成本：`token-budget.test.mjs`、`token-prompt-memory.test.mjs`、`perf-metrics.test.mjs`、`audit-log.test.mjs`。
- 原生 helper 源与夹具：`*.test.cs`、`*.test.ps1`、`pointer-host-window.ps1`、`pointer-layer-private.py`、`run-pointer-isolated.py`、`tool-catalog-fixture.mjs`、`cua-helper-manifest.mjs`。

`*.test.mjs` 多数可用 `node scripts/<文件名>` 单独运行；依赖 Windows 原生 helper、真实窗口或本机 rc.4 安装包的用例，按文件头说明和 `DSH_UIA_QA_ASAR` 环境要求执行。验收结果与说明统一放 [docs/0.10.10](../docs/0.10.10/)。
