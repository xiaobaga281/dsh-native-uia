# 御屏 · dsh-native-uia

给 DeepSeek Harness（DSH）桌面端提供 **Windows 电脑操控纯增益插件**（当前版本 **0.9.3**），零重复实现、职责边界清晰：

![御屏 · dsh-native-uia — Windows 电脑操控纯增益插件](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.3/promo/00-hero.png)

### 宣传图：视觉、守卫与指示层

| 看清每一个自绘界面 | 高危必拦，经验常驻 |
|---|---|
| 稀疏 UIA 树自动唤醒 `wgc.exe` + `ocr.exe`，支持 `#1..#N` 真画框 Set-of-Mark。 | `beforeDispatch` 高危确认卡支持自定义意见原文回传，经验自动沉淀为跨会话笔记与 `{{param}}` 配方。 |
| ![视觉增强](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.3/promo/02-vision.png) | ![守卫与记忆](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.3/promo/03-guard-memory.png) |

| 172 × 44 的呼吸 | 封面 · 纯增益架构 |
|---|---|
| 顶部鲸鱼胶囊、四边氛围光、6 项独立开关、`WDA_EXCLUDEFROMCAPTURE` 与 40ms `Esc` 急停。 | 基于内置官方 `0.3.0-rc.1` CUA 内核与宿主能力复用的 `v0.9.0` 架构总览。 |
| ![指示层与控制](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.3/promo/04-indicator.png) | ![封面](https://cdn.jsdelivr.net/gh/xiaobaga281/dsh-native-uia@v0.9.3/promo/01-cover.png) |

图片源文件与零依赖渲染脚本位于 `promo/`（运行 `node promo/render_posters.mjs` 即可重新出图）。

- **内核层（`kernel/`）**：内嵌 MIT 许可的官方 `dsh-computer-use` / `dsh-cua` / `dsh-cua-windows`（`0.3.0-rc.1`，含预编译 `dsh-cua-windows.exe` 与 `zod` 纯 ESM 运行时），并叠加内核级增益：`beforeDispatch` 守卫、`afterDispatch` 稀疏 UIA 树自动融合 OCR，以及授权卡「输入你的答案」自定义意见原文回传模型。
- **宿主复用层（`cordis.patch.yml`）**：直接复用 DSH 宿主内置的 CUA 前端槽位（聊天流折叠动作行、带应用图标专用授权卡、授权轻提示、会话侧栏图标）、`app-cast`（60fps GPU 零拷贝实时投屏与右侧栏停靠，传输层复用宿主已挂载的 `frame-forwarding` 行）和 `cua-animations`（Direct3D12 逐窗高亮与点击落点波纹），**绝不重复造轮子**。御屏只声明自己真正需要的那一份：宿主已提供的行（如 `frame-forwarding`）不再重复插入——重复插入会变成第二个同模块实例、重复注册服务导致启用失败，同时会被 DSH 判定成"别的配置仍在使用本组合包"而拒绝卸载。宿主没提供传输层时（office 组合包是 DSH 的可选组合包，新 profile 默认没有），御屏在运行时自己挂一份并随卸载一起释放。
- **纯增益扩展层（`src/` + `worker/bin/`）**：
  - `guard.js`：只读观察模式（`READ_ONLY_MODE`）+ `Esc` 1.5s 急停闩锁（`HALTED_BY_USER`）+ 高危操作弹窗确认卡（含自定义意见回传）；
  - `vision-daemon.js` + `yuping-tools.js`：常驻 `wgc.exe --daemon`（含 `PrintWindow` 自动降级）+ `ocr.exe --daemon`，当 `getState()` 返回稀疏控件树（`< 5` 行）时**自动附带 WinRT OCR 坐标摘要**（省一轮 LLM 往返），并提供显式 `computer_parse` 与真画框 `computer_annotate`（Set-of-Mark `#1..#N` 标注 PNG）；
  - `notes.js` + `recipes.js`：跨会话每应用经验笔记（`computer_note`，自动回注系统提示）与半自动参数化 `cua_run_code` 配方库（`computer_recipe`），点击详情页 `native-uia` 组件标题即可打开专用管理面板，支持查看/编辑脚本、管理 `{{param}}` 参数模板与 JSON 批量导入导出。
- **御屏外观与指示层（`client/client.js` + `worker/indicator-server.ps1`）**：设置页 1:1 胶囊预览 + 独立开关（氛围光 / 胶囊 / 薄云 / 截屏排除 / GPU 实时小屏 / 逐窗与点击动效 / 已授权应用一键撤销），桌面顶部 172×44 DSH 鲸鱼控制胶囊 + 四边氛围光 + `WDA_EXCLUDEFROMCAPTURE` + 40ms 全局 `Esc` 急停。

## 目录架构（单一职责、零重复）

```text
dsh-native-uia/
├── cordis.patch.yml          # 声明式组装：ui-cua + native-uia + app-cast + cua-animations（frame-forwarding 复用宿主已挂载行）
├── src/
│   ├── index.js              # 极简组装入口（生命周期、内核挂载、事件桥接、Esc 看门狗）
│   ├── preferences.js        # 统一偏好桥（将御屏设置实时同步到 ui-cua，无重复服务注册）
│   ├── guard.js              # 单一事实来源：OBSERVE_METHODS、只读拦截、Esc 闩锁、高危确认卡
│   ├── vision-daemon.js      # wgc.exe / ocr.exe 常驻助手（专供 OCR 与 Set-of-Mark 画框）
│   ├── yuping-tools.js       # 4 个纯增益工具：computer_parse / computer_annotate / computer_note / computer_recipe
│   ├── notes.js              # 跨会话应用经验笔记（~/.dsh/native-uia/notes/）
│   ├── recipes.js            # 跨会话可复用配方库（~/.dsh/native-uia/recipes/）
│   ├── state.js              # 持久化设置与运行时摘要状态
│   ├── themes.js             # 氛围光配色与胶囊样式表
│   ├── activity-window.js    # 桌面指示层租约、心跳、平滑滞留与动态重绘
│   ├── dashboard.js          # 127.0.0.1:3099 回环配置接口（/api/summary, /api/action）
│   └── worker-client.js      # indicator-server.ps1 stdio JSON-RPC 客户端
├── kernel/                   # 内置官方 MIT 0.3.0-rc.1 最小运行时（无冗余死文件）
│   ├── computer-use/         # ComputerUseRegistry
│   ├── cua/                  # 调度、授权、PTC 桥接（含 beforeDispatch 与自定义意见透传）
│   ├── cua-windows/          # Windows 原生适配 + precompiled dsh-cua-windows.exe
│   └── zod/                  # 内嵌 MIT Zod v4 纯 ESM 运行时
├── client/
│   └── client.js             # 主详情页设置面板（plugins.bundle.config）+ native-uia 组件配方/笔记管理面板（plugins.row.config）
├── worker/
│   ├── indicator-server.ps1  # 顶部鲸鱼胶囊 + 四边氛围光 + 全局 Esc 急停
│   ├── ps-stdio.ps1          # JSON-RPC stdio 工具
│   ├── assets/               # DSH 鲸鱼矢量路径
│   └── bin/                  # wgc.exe / ocr.exe 及 C# 源码与构建脚本
├── scripts/
│   ├── verify.mjs            # 静态解析、洁净度、peerDependencies 与契约闸门
│   ├── regression-guard.mjs  # 高危确认卡、自定义意见、只读与 Esc 闩锁回归
│   ├── check-lease.mjs       # 指示层租约 / 心跳 / settle() / 配置透传回归
│   ├── smoke-kernel.mjs      # 原生二进制与守护进程冒烟
│   ├── test-real-machine.mjs # 实机全链路验收（真窗 WGC + 内存 OCR + 真画框 SoM + 指示层）
│   └── install.mjs           # 注册/卸载到 DSH profiles
└── market/                   # DSH 插件市场索引
```

## 验证命令

```powershell
npm run check           # 静态解析、洁净度、peerDependencies、契约与安全校验
npm run test:guard      # 高危确认卡 + 自定义意见透传 + 只读模式 + Esc 急停闩锁
npm run test:lease      # 指示层租约 / 心跳 / settle() / 独立开关回归
npm run smoke:kernel    # dsh-cua-windows.exe / wgc.exe / ocr.exe / indicator-server.ps1 冒烟
npm run test:live       # 实机全链路测试（真窗 WGC + 内存直传 OCR + 真画框 SoM + Dashboard + 指示层）
```
