# 御屏三条能力路线独立验收

最终实测见[前台真实窗口验收](FOREGROUND.md)：70 次业务完成、30 次预期负对照，未出现其他失败。本页介绍夹具、早期浏览器几何对照及复核方法；夹具本身不是插件操作成功的证据。历史十路线、每路线十次的原始记录与结果定义保持在 [0.10.10-capability-gap](../capability-gap/README.md)。

## 浏览器正负控（已运行）
从插件根目录执行 `node docs/0.10.10/capability-gap-acceptance/check-geometry.mjs`；可附加输出 JSON 的目标路径；非默认安装的 Edge 可设 `EDGE_EXE`。验证使用单独的全新临时 Edge 配置，只打开 loopback。原列表页面 HTML 逐字从历史服务转发，未改旧报告。几何观察器只在独立诊断页运行，且不用于任何插件成功判定。

- 原列表内容高/视口高 360/360，尝试设 scrollTop=10000 后仍为 0，首项仍为项目 0。它是**无滚动空间的负控**。
- 新夹具内容高/视口高 80000/360，有 2000 项，每项 40px；保留真正的内层滚动容器，只渲染当前可见范围及一行缓冲。浏览器滚至 10000 后，首项变为项目 250。父面板也可滚，滚错对象不算成功。
- [geometry.json](./geometry.json) 是浏览器布局证据，**不证明插件已完成滚动或点选**。

## 真窗回归：禁止把只分派和页面几何算为成功

1. 启动 `node docs/0.10.10/capability-gap-acceptance/fixture.mjs`。它打印仅限本机的 `base`、原始服务 `historic`。对于每一轮正例，在独立测试窗口访问 `<base>/<唯一轮号>/virtual`；旧负例为同路径末段 `flat`。确认窗口属于新临时 Edge 配置（进程/句柄/唯一标题三者匹配）。原报告的 HWND 不具备许可，也不能沿用。
2. 候选必须通过真实 DSH profile 加载，并核对监控状态为 `active / embedded`，从实际 API 检查有 `revealListItem`；保留 systemInput=false。若使用官方 `cua-mcp`，它默认加载的是原生 provider，不是候选。采用临时 DSH_HOME 和临时插件 dataDir，隔离 HOME/USERPROFILE 与 helper 缓存。`DSH_CUA_CONSENT=elicit`；由本人选择本会话允许，不使用预设同意、不复制之前的许可。不能把直接调用 helper、模拟授权、CDP/DOM 操作或单测当作真窗。
3. 从此物理窗口重读 UIA 树、同窗截图。只按实际容器 role/name、行 role/完整名称和容器内的相对点调用 `win.revealListItem({container:{role,name},role:itemRole,name:fullItemName,x,y,relative:true,deltaLinesY:-1,maxSteps:128})`，坐标是窗口 0..999 的相对值，不是屏幕像素。仅在 `status === 'found'` 时对该 `elementId` 单击一次；同名标题不算找到。核对 `GET <base>/<轮号>/state` 的**新** `{run,ok:true,item:250}`，以及重新读取该窗口的 UIA 确有 `VLIST_SUCCESS`。不可滚/找不到的验证记录明确状态与次数，不自动点击或反向尝试。
4. 其余路线使用历史服务的实际受控页面，每轮重载并清空对应状态。在 iframe 用同源/跨源两页分别检查真实回执及 origin；Shadow 用 open/closed 分开记；Canvas 只要树中找不到就保留 UIA-only 的负例。新增可发现路线应调用真实注册的 `computer_find({appHandle,windowId,query:'提交订单',fresh:true})`，核对同窗的新截图/唯一完整视觉标记后，仅在合成页点击一次。真实页面回执及 UIA 的新 `CANVAS_SUCCESS` 缺一不可。官方默认 cua-mcp 通常只导出三个 CUA 工具，不可拿直接调用 OCR daemon 冒充 `computer_find`。
5. 富文本区要看编辑器中的追加标记、原来同一粗体元素及原文本、页面新 input 回执、重新读出的编辑器及 `RICHTEXT_SUCCESS`，别把标题里的标记算成结果。把全段 setValue 当显式破坏性负例，原格式丢失才算记录到风险，不算完成保格式输入。

逐次记录 case、轮号、候选清单、窗口绑定、最新观察、实际动作/派发、OFF/拒绝或超时、真实页面回执、回读可见项/状态、耗时和结论。按路线报告 N、原始证据和限制；未跑到的情况记未测，绝不填 10/10。使用后停止这两个测试服务并关闭仅属于本轮的临时窗口。

