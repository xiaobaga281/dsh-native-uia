# 脚本索引

独立程序回归：`pointer-schema-rc4.test.mjs` 使用本机宿主的 PTC 注册表、工具步骤和执行流水线，在一个程序中依次调用 CUA、查找和等待，检查会话隔离、宿主禁用、释放及旧绑定失效。程序求值、窗口和 OCR 为夹具，不代表模型或桌面提速。`cua-runtime-decision.test.mjs` 运行技能中的 `moveBy` 示例并验证非法参数不会派发。

rc.1 续轮回归覆盖同应用首窗最后观察和逐窗回读（`parallel-input.test.mjs`）、私有观察不请求视觉绑定（`dispatch-safety.test.mjs`）、带引号的原生滚动与选择模式、相邻读树合并边界（`virtual-list*.test.mjs`）、过期帧迟到复核（`vision-daemon.test.mjs`）及旧面板退役与重挂（`capture-exclude.test.mjs`）。[真机对照](../docs/README.md#dsh-040-rc1)区分同应用、多应用、控件类型和冷热状态。

2026-12-30 增益强化新增回归覆盖：ASCII 暂存回退、并行填字 4096 长度与官方 `disabled`/`valueWritable=false` 标记、虚拟列表 `deltaLinesX`/`maxDepth`/`maxElements`/`ComboBox`、`foreground` 下后台虚拟鼠标可用与 `screenPoint` 扩展、`computer_wait` 的 `anyTexts`/`text_changed`/`includeImage`/区域稳定双哈希/静止窗 `text_gone`、`computer_annotate` 的 `region`/`query`/`maxMarks`、`computer_screen` 区域 OCR 与裁剪附图、`computer_popup` 的 `INSPECT`/`drag`/修饰键/锁外悬停、`scopedFrames` 取消与 byte 上限、常驻 `window-image` Worker、以及 4 个自研助手重编译协议探测。

`scripts/` 放御屏的验收、测试、安装与夹具。统一入口在根目录：`npm run check` → `node scripts/verify.mjs`。脚本默认从仓库根目录运行；`qa-host.mjs` 优先采用参数或 `DSH_UIA_QA_ASAR`，其次使用 `DSH_INSTALL_DIR`、当前 Electron 或运行中的 DSH、Windows 卸载注册信息，最后检查常规安装目录。多份候选需显式选择。无宿主时总验收标明跳过，`pointer-e2e.test.mjs` 可设 `DSH_UIA_QA_REAL_TOOLS=1` 强制真实编译器。

`node scripts/artifact-report.mjs` 只读报告内核版本、视觉清单、离屏记录、指针限制、动效、字体与文件摘要。它不会重写发布校验值。

同步内核时，`kernel-alpha2-compat.test.mjs` 从指定宿主归档读取全部 peer 版本，核对 DSH 与 npm 的版本范围，并检查桌面运行时与 Windows CUA 包声明的 DSH 组件依赖。`cua-helper-manifest.mjs --check` 另核对随包投屏助手自身清单的架构和 SHA-256。发布检查还会核对原生文件的 Git 对象，防止解压 npm 包后相同时间戳、相同大小的替换未被 Git 识别。复现步骤见[rc.1 验收](../docs/README.md#dsh-040-rc1)。

上传前在源码仓库设置 `DSH_UIA_REQUIRE_TRACKED=1` 并运行 `npm run check`，检查新增文件及 Git 换行转换。另在专用测试窗运行 `node scripts/pointer-host.test.mjs` 和 `node scripts/pointer-e2e.test.mjs`，后者设置 `DSH_UIA_QA_REAL_TOOLS=1`。核实各窗 Click 次数、混合长短按、未到齐的并行组、撤权和取消。安装包可在解压后不带 Git 检查选项独立跑 `npm run check`。

## 主要入口

| 脚本 | 用途 |
| --- | --- |
| `verify.mjs` | 全量验收闸门（`npm run check`）；含官方助手退役覆盖字段的部署回归 |
| `install.mjs` | 插件安装、卸载与状态（`npm run install-plugin` / `uninstall-plugin` / `status`） |
| `test-real-machine.mjs` | 需要真实桌面与显式授权的实机检查（`npm run test:live`） |
| `smoke-kernel.mjs` | 内核快速冒烟（`npm run smoke:kernel`） |
| `regression-guard.mjs`、`check-lease.mjs` | 回归守卫与租约检查（`npm run test:guard` / `test:lease`） |

## 其余文件

- 技能维护：`cua-runtime-decision.test.mjs` 用对象桥和隔离夹具验证窗口选择、写后复核、对话框歧义与回执。安装包回归 `pointer-schema-rc4.test.mjs` 对照技能分组表和注册工具，执行跨窗输入示例并走 PTC 派发；`kernel-alpha2-compat.test.mjs` 核对按需加载的正文完整且只出现一次。
- 核心、宿主与内核：`*-rc4.test.mjs`、`host-compat.test.mjs`、`cua-helper-stage.test.mjs`、`cua-runtime-decision.test.mjs`、`scene-*.test.mjs`、`install-uninstall.test.mjs`、`worker-shutdown-budget.test.mjs`（退出时子进程关闭预算、并发关闭请求合并与不重复拉起回归）。
- 详情页 UI：`capture-exclude.test.mjs` 使用实际客户端组件加合成宿主连接，验证保护/异常与配置、配方笔记入口和按需订阅切换，不读取用户正文。
- 纯视觉状态及外观：`border-relay.test.mjs`、`silk-return.test.mjs`（正常末窗、静态接续、晚回执、急停、减动效与重建的视觉-only交接）、`silk-runtime.test.mjs`、`capsule-appearance.test.mjs`、`silk-motion.test.ps1`（Windows/WPF 离屏连续形变、几何与颜色验证）、`signature-motion.test.ps1`（真实字形、四 DPI 与双主题、关闭/早停/减动效）；私有运行清单及两项目锁/实际DLL产品版本；不创建目标窗口或执行输入）。
- 内核传输：`native-client.test.mjs` 用纯 Node 内存流验证单一 `NativeClient` 的详细底层传输错误与 `wire` / `assertDispatch` 回执钩子。
- 输入、指针与并发：`parallel-input*.test.mjs`、`pointer-*.test.mjs`、`window-grant.test.mjs`、`protection-scope.test.mjs`、`dispatch-safety.test.mjs`。
- 悬停弹窗用 `python scripts/run-pointer-isolated.py <node.exe绝对路径> host` 在独立桌面验收。真实 WinForms 控件的事件日志与独立窗口枚举同时验证消息顺序、坐标、停留、弹窗可见、双窗并行、取消及标题变化。安装包编译和授权撤销另外覆盖在 `pointer-schema-rc4.test.mjs` 与 `pointer-hub.test.mjs`。
- 共享 JSON 行传输：`line-process.test.mjs`（UTF-8、长响应分片、行序/重入、代际与缓冲旧边界；不启动真实输入窗口）。
- 观察、等待与截图：`vision-*.test.mjs`、`hash-wait.test.mjs`、`wait-region-private.test.mjs`、`image-return.test.mjs`、`observation-output.test.mjs`、`wgc-*.test.mjs`。
- 弹窗、编辑与列表：`popup.test.mjs`、`rich-edit.test.mjs`、`virtual-list.test.mjs`、`virtual-list-edge-correction.test.mjs`（自适应 native 露边动作与观察身份负控）、`selection-outcome.test.mjs`（现有选择动作和合成业务回执）、`virtual-list-selection-observation.test.mjs`（同一稳定列表观察的明确选择状态、无额外派发及缺失字段兼容）。`popup-child-surface.test.cs` 与生产弹窗助手一起编译，离屏 WinForms 父窗/子表面夹具验证子 HWND 枚举、PrintWindow 捕获、消息悬停点击与几何变化后的绑定拒绝。
- 提示词与成本：`token-budget.test.mjs`、`token-prompt-memory.test.mjs`、`perf-metrics.test.mjs`、`audit-log.test.mjs`。
- 宿主侧速度基准与权限快读回归：`perf-chain-bench.mjs`（控件树解析/序列化与文件锁争抢微基准）、`perf-permission-trace.mjs`（真实内嵌 provider 与宿主 DomainFacility，原生请求使用替身，分别计数应用锁、域打开次数与派发耗时）、`permission-store-fast-read.test.mjs`（真实 `DomainFacility`/`JsonStorageBackend`，验证 profile 与存储根分离、持有写锁时仍能快读、首次迁移、文件头校验、排队取消与超时、OCR 期间跨进程撤权拒绝返回原树；接入 `verify.mjs`）。
- 原生 helper 源与夹具：`*.test.cs`、`*.test.ps1`、`pointer-host-window.ps1`、`pointer-layer-private.py`、`run-pointer-isolated.py`、`tool-catalog-fixture.mjs`、`cua-helper-manifest.mjs`。
- 并行操控复核：`parallel-input-generic.test.mjs` 增加单次独立回读耗时 450 ms 仍确认且不重写、四路串行读树按实测延迟延长回读窗口的回归；数值控件还区分 RangeValue 精确十进制等值与不放宽的文本/单位输入。`pointer-host.test.mjs` 验证 `hello.parallelBatch`、cohort 同帧投递、越界整组预检零投递，以及标准 WinForms 按钮真正产生唯一 `Click`、取消/clearAll 不误点。设 `POINTERHOST_TEST_SLOW=1` 可加测指针停留与淡出，断言数随测试选项及隔离桌面的 DWM 能力变化。`pointer-hub.test.mjs` 验证支持批量能力时跳过重复 `pointer.inspect` 且对双击/拖拽保留原路径。`scene-ledger-host-rc4.test.mjs` 另在真实 DSH Cordis 上验证旧版清零账本升级、pending 账本保留和独立 root 隔离。

开发仓库（非 npm 分发）另有[官方 DPI 历史根因证据](../docs/1.0.0/general-capability-plan-20261225/native-dpi/README.md)与 [WinForms 接收夹具](../docs/1.0.0/general-capability-plan-20261225/dpi-fixture/README.md)：从根目录执行 `node --test docs/1.0.0/general-capability-plan-20261225/dpi-fixture/check-receiver.test.mjs`；人工日志正负对照不等于实机，真实窗口流程需单独获准。夹具不属于安装包运行依赖，不隐式并入安装包门禁。无焦点/独立 COM 实验及原生补丁候选的旧运行脚本已退役删除。

`*.test.mjs` 多数可用 `node scripts/<文件名>` 单独运行；依赖 Windows 原生 helper、真实窗口或本机受支持的 DSH 安装包的用例，按文件头说明和 `DSH_UIA_QA_ASAR` 环境要求执行。当前候选的版本与验收见 [1.0.0 记录](../docs/1.0.0/README.md)；历史各轮按[文档索引](../docs/README.md)查阅。
