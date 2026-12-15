# 御屏 · dsh-native-uia

给 DeepSeek Harness（DSH）桌面端提供 **Windows 电脑操控纯增益插件**（当前版本 **0.9.8**），零重复实现、职责边界清晰：

> ⚠️ **与官方操控插件二择一（互斥）**：御屏已内嵌同一份官方 MIT `dsh-cua-windows` 内核，**请勿再同时启用官方 `@deepseek-ai/dsh-cua`（ui-cua）插件**。两者同时启用会重复注册 `computerUse` 操控服务与内核实例，导致插件启用失败或操控行为不确定。单装御屏即可获得官方全部能力与本插件全部增强；若你已在用官方 CUA，请先停用它再启用御屏。

![御屏 · dsh-native-uia — Windows 电脑操控纯增益插件](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.8/promo/00-hero.png)

### 宣传图：视觉、守卫与指示层

| 看清每一个自绘界面 | 高危必拦，经验常驻 |
|---|---|
| 稀疏 UIA 树自动唤醒 `wgc.exe` + `ocr.exe`，支持 `#1..#N` 真画框 Set-of-Mark。 | `beforeDispatch` 高危确认卡支持自定义意见原文回传，经验自动沉淀为跨会话笔记与 `{{param}}` 配方。 |
| ![视觉增强](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.8/promo/02-vision.png) | ![守卫与记忆](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.8/promo/03-guard-memory.png) |

| 172 × 44 的呼吸 | 封面 · 纯增益架构 |
|---|---|
| 顶部鲸鱼胶囊、四边氛围光、6 项独立开关、`WDA_EXCLUDEFROMCAPTURE` 与 40ms `Esc` 急停。 | 基于内置官方 `0.3.0-rc.2` CUA 内核与宿主能力复用的 `v0.9.0` 架构总览。 |
| ![指示层与控制](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.8/promo/04-indicator.png) | ![封面](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.8/promo/01-cover.png) |

图片源文件与零依赖渲染脚本位于 `promo/`（运行 `node promo/render_posters.mjs` 即可重新出图）。

- **内核层（`kernel/`）**：内嵌 MIT 许可的官方 `dsh-computer-use` / `dsh-cua` / `dsh-cua-windows`（`0.3.0-rc.2`，含预编译 `dsh-cua-windows.exe` 与 `zod` 纯 ESM 运行时），并叠加内核级增益：`beforeDispatch` 守卫、`afterDispatch` 稀疏 UIA 树自动融合 OCR、授权卡主观意见透传、应用授权窗口绑定与在途急停。内嵌副本相对上游的本地补丁记录在 `kernel/UPSTREAM.md`，并通过 `engines.dsh = 0.3.0-rc.2` 锁定兼容的宿主版本。
- **宿主复用层（`cordis.patch.yml`）**：直接复用 DSH 宿主内置的 CUA 前端槽位（聊天流折叠动作行、带应用图标专用授权卡、授权轻提示、会话侧栏图标）、`app-cast`（60fps GPU 零拷贝实时投屏与右侧栏停靠，传输层复用宿主已挂载的 `frame-forwarding` 行）和 `cua-animations`（Direct3D12 逐窗高亮与点击落点波纹），**绝不重复造轮子**。御屏只声明自己真正需要的那一份：宿主已提供的行（如 `frame-forwarding`）不再重复插入——重复插入会变成第二个同模块实例、重复注册服务导致启用失败，同时会被 DSH 判定成"别的配置仍在使用本组合包"而拒绝卸载。宿主没提供传输层时（office 组合包是 DSH 的可选组合包，新 profile 默认没有），御屏在运行时自己挂一份并随卸载一起释放。
- **纯增益扩展层（`src/` + `worker/bin/`）**：
  - `guard.js`：只读观察模式（`READ_ONLY_MODE`）+ 全局 `Esc`/面板停止（中止在途调用并短暂拦截排队操作 `HALTED_BY_USER`，1.5 秒后自动失效，不设持久锁定）+ 高危操作弹窗确认卡（含自定义意见回传、held modifier 跨请求识别与请求级真实应用身份）；多会话各自保存目标与 turn，避免一个会话结束让另一个会话提前收尾；
  - `vision-daemon.js` + `yuping-tools.js`：常驻 `wgc.exe --daemon`（含 `PrintWindow` 自动降级）+ `ocr.exe --daemon`，当 `getState()` 返回稀疏控件树（`< 5` 行）时**自动附带 WinRT OCR 坐标摘要**（省一轮 LLM 往返），并提供显式 `computer_parse`、`computer_find`（UIA 快照 + 新鲜 OCR 排序定位）、`computer_wait`（文字出现/消失或画面变化，画面未变时跳过 OCR）、真画框 `computer_annotate`（Set-of-Mark `#1..#N` 标注 PNG）。这些显式工具都必须携带同一会话 `getApp` 得到的 `appHandle` 与该应用已观察的 `windowId`，沿用官方按应用授权；标注 PNG 只保留最新 24 张。另有 `computer_screen` 整屏/多显示器截图：`monitor=all` 抓所有显示器并集（支持负坐标原点），也可 `primary` 或单屏序号，可选 WinRT OCR 并把文字坐标换算成虚拟屏幕全局像素 `px` 与 0..999 相对坐标 `rel`，`screen-*.png` 只保留最新 12 张；注意它抓的是**当前可见桌面的合成画面**（包含覆盖在上的其它窗口），含敏感内容时需用户知情，按应用窗口取图仍请用 `computer_parse` / `computer_annotate`。
  - `notes.js` + `recipes.js`：跨会话每应用经验笔记（`computer_note`，自动回注系统提示）与半自动参数化 `cua_run_code` 配方库（`computer_recipe`），点击详情页 `native-uia` 组件标题即可打开专用管理面板，支持查看/编辑脚本、管理 `{{param}}` / `{{param|json}}` / `{{param|str}}` 参数模板、版本历史/回滚与 JSON 批量导入导出。笔记拒绝疑似密码/令牌/验证码；配方只保留最近 5 个历史版本。详情页两个面板共用 `/api/summary`：默认只返回轻量基础字段（含 `notesCount` / `recipesCount`），笔记与配方正文需 `?include=notes,recipes` 按需拉取，`plugins.bundle.config` 面板（`ConfigPanel`）只用基础字段。
  - `audit.js` + `redaction.js` + `doctor.js`：脱敏操作审计（`audit.jsonl`，文本参数只记录长度）、状态面板最近审计摘要，以及「环境自检」按钮（检查 Windows/WGC/OCR 助手、官方授权服务、在途急停服务和数据目录）。
- **御屏外观与指示层（`client/client.js` + `worker/indicator-server.ps1`）**：设置页 1:1 胶囊预览 + 独立开关（氛围光 / 胶囊 / 薄云 / 截屏排除 / GPU 实时小屏 / 逐窗与点击动效），内置官方「已保存的应用权限」列表（应用图标、始终允许 / 始终拒绝 / 当前会话临时拒绝、「再次询问」撤销；读取失败会显示错误与重试，图标失败不缓存并在下次刷新重试），桌面顶部 172×44 DSH 鲸鱼控制胶囊 + 四边氛围光 + `WDA_EXCLUDEFROMCAPTURE` + 40ms 全局 `Esc` 中断本轮操控（不锁定，之后重新发起照常走授权流程）。

## 目录架构（单一职责、零重复）

```text
dsh-native-uia/
├── cordis.patch.yml          # 声明式组装：ui-cua + native-uia + app-cast + cua-animations（frame-forwarding 复用宿主已挂载行）
├── locale/                   # 宿主插件清单的中英文标题与描述
├── src/
│   ├── index.js              # 极简组装入口（生命周期、内核挂载、事件桥接、Esc 看门狗）
│   ├── preferences.js        # 统一偏好桥（将御屏设置实时同步到 ui-cua，无重复服务注册）
│   ├── guard.js              # 单一事实来源：OBSERVE_METHODS、只读拦截、Esc 闩锁、高危确认卡
│   ├── application-grants.js # 读取官方 cuaAccess 已保存的应用授权与图标（带短时缓存）
│   ├── vision-daemon.js      # wgc.exe / ocr.exe 常驻助手（专供 OCR 与 Set-of-Mark 画框）
│   ├── line-process.js       # CuaWorker/LineDaemon 共用的子进程 JSON 行传输：spawn/分帧/代际守卫
│   ├── vision-wait.js        # 等待引擎：computer_wait 的文字出现/消失与画面变化轮询
│   ├── yuping-tools.js       # 7 个纯增益工具：parse / annotate / find / wait / screen / note / recipe
│   ├── notes.js              # 跨会话应用经验笔记（~/.dsh/native-uia/notes/）
│   ├── recipes.js            # 跨会话可复用配方库（~/.dsh/native-uia/recipes/）
│   ├── slug.js               # notes/recipes 共用的 slug 归一化（是否去 .exe 与截断长度由调用方决定）
│   ├── audit.js              # 本地脱敏操作审计日志（受限 JSONL）
│   ├── redaction.js          # 密码、令牌等敏感文本/键脱敏
│   ├── state.js              # 运行时状态 Store（偏好由 index.js 持久化为 settings.json）
│   ├── session-registry.js   # 会话簿记单一事实来源：目标 / 活跃 turn 与 agent / 当前会话 / UIA 快照缓存（8 窗、64 agent 上限）
│   ├── themes.js             # 氛围光配色与胶囊样式表
│   ├── activity-window.js    # 桌面指示层租约、心跳、平滑滞留与动态重绘
│   ├── dashboard.js          # 127.0.0.1:3099 回环接口（summary/state/action）；来源/令牌校验与端口重试
│   ├── doctor.js             # 无副作用的环境/能力自检
│   └── worker-client.js      # indicator-server.ps1 stdio JSON-RPC 客户端
├── kernel/                   # 内置官方 MIT 0.3.0-rc.2 最小运行时（无冗余死文件）
│   ├── UPSTREAM.md           # 上游来源、本地补丁与已裁减副本说明
│   ├── computer-use/         # ComputerUseRegistry
│   ├── cua/                  # 调度、授权与 PTC 桥接（含 beforeDispatch、OCR 融合、急停与窗口读取授权）
│   ├── cua-windows/          # Windows 原生适配 + precompiled dsh-cua-windows.exe
│   └── zod/                  # 内嵌 MIT Zod v4 纯 ESM 运行时
├── client/
│   └── client.js             # 主详情页设置面板（plugins.bundle.config）+ native-uia 组件配方/笔记管理面板（plugins.row.config）
├── worker/
│   ├── indicator-server.ps1  # 顶部鲸鱼胶囊 + 四边氛围光 + 全局 Esc 急停
│   ├── ps-stdio.ps1          # indicator-server.ps1 的 stdio JSON 分帧/转义辅助
│   ├── screen-capture.ps1    # 整屏/多显示器一次性截图（VirtualScreen + CopyFromScreen，输出单行 JSON）
│   ├── assets/               # DSH 鲸鱼矢量路径
│   └── bin/                  # wgc.exe / ocr.exe、C# 源码与 build-*.ps1 重建脚本
├── scripts/
│   ├── verify.mjs            # 静态解析、洁净度、兼容声明、契约与 Dashboard 安全闸门
│   ├── regression-guard.mjs  # 守卫、OCR 工具授权、视觉工具、笔记/配方治理与守护进程回归
│   ├── check-lease.mjs       # 指示层租约 / 心跳 / settle() / resume() / 配置透传回归
│   ├── smoke-kernel.mjs      # 原生二进制与守护进程冒烟
│   ├── test-real-machine.mjs # 实机全链路验收（真窗 WGC + 内存 OCR + 真画框 SoM + 指示层）
│   └── install.mjs           # 注册/卸载到 DSH profiles
├── market/                   # DSH 插件市场索引
└── promo/                    # README 宣传图渲染脚本、网页源稿与图片资源（不随 npm 包发布）
```

## 验证命令

```powershell
npm run check           # 静态解析、洁净度、peerDependencies、契约与安全校验
npm run test:guard      # 守卫/急停 + OCR 工具授权 + find/wait + 笔记/配方治理 + 守护进程回归
npm run test:lease      # 指示层租约 / 心跳 / settle() / resume() / 独立开关回归
npm run smoke:kernel    # dsh-cua-windows.exe / wgc.exe / ocr.exe / indicator-server.ps1 冒烟
npm run test:live       # 实机全链路测试（真窗 WGC + 内存直传 OCR + 真画框 SoM + Dashboard + 指示层）
```
