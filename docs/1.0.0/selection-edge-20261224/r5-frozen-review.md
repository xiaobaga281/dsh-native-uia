# 通用能力续轮：选择、露边项与浮层（2026-12-24）

候选针对本地御屏 1.0.0、宿主 DSH 0.4.0-alpha.1。此文是能力组的隔离候选及证据边界；最终实际 D 目录的合并、整轮门禁和文件摘要由唯一集成者另行复核。此前官方安装 ASAR SHA-256 a04e4340e28146a6c893922849457fd9122cc4ca430cdff356de010cfadc2f0b，当前实盘重新摘要一致。

## P0 官方宿主真实发现

旧记录：自建 WinForms/WPF 两目标 `APP_NOT_RUNNING`，正式应用授权、树读、实际输入、业务回执均为 0。此次核实旧 QA 匹配代码过度依赖 Windows `listApps` 未必公布的 pid 或 identity.executablePath。不可反推所有目标 APP_NOT_RUNNING。

隔离真实专用夹具 ready，但正式 live 8 行未匹配。另行授权的活动桌面专用受控测试中，正式宿主 `listApps` 返回10项，两种自建 fixture 各有唯一 returned opaque live ID（WF、WPF）。不使用无关应用记录、标题猜测或 HWND 兜底。到达 `getApp` 首次使用信息卡后暂停，未代答；获准继续的下一轮因自然物理鼠标/前台发生变化，按约立即中止并清扫。未到应用授权卡、0次实际树读、0次真实派发、0次业务尝试。故恢复发现入口的证据是**真实2/2夹具唯一发现**，并非选择、列表或浮层真实操作成功率。实际授权路径与控制业务仍待独立无干扰测试。

## P1 露边项：唯一产品新增

现有 `revealListItem` 默认或显式整数步长的路不变，不新增工具、参数或自动点击。只在已明确 opt-in 的 `autoDown`/`autoUp` 下：若当前最新非截断树内同一实际容器出现唯一纵向露边项，保持当前方向、剩余步数和原观察预算，并在原本等待稳定的期间确认目标ID/几何/视口至少220ms仍一致，才允许**一次**边缘校正。树中已知同名隐藏项、横向不居中、方向相反、预算已耗、换 presenter、观察被替换等不增加派发。先用现有公开 `listActions`，实际广告 `ScrollItem.ScrollIntoView` 才走原 `performAction`，明确带同一个 snapshotId，并且在查询前后核对同一个真正被接受的 facade 私有 observation token（provider复用同字符串不能冒充原观察）；不提交旧 ID。校正要求 anchor、真实稳定祖先及实际 ScrollPattern presenter 的 RuntimeId 和完整 role/name 路径唯一且前后一致，全已观测同集合的同名项目（含隐藏包装下项目）只能有1。原指针消息通道没有绑定 exact CUA snapshotId 的既有接口，经独审撤销首次候选中额外自动 pointer fallback；原默认/固定/已有显式 pointer 滚轮不改，也不自动切换官方系统鼠标。若原生未广告，保留 partial。若动作已尝试且结果不明/未派发/无变化/目标已消失/同名但换容器，不走任何另一路重试或再滚。原有滚后 STALE_SNAPSHOT 最多两次只读重取机制复用，校正后的最终行ID必须来自至少两个相互不同且不同于校正前旧 snapshotId 的稳定中心新树，旧快照不能伪装新观测；容器路径或真正身份无法再证明时直接不返回ID。最终已校正结果返回前复用同一私有token校验，若最后接受的树又被并发读取替换，返回 observation_changed，不返回旧ID或再次派发。仍不选中/点击。无新安全框架或新权限.

对照（现行桥+合成native）原1px露边项：6读/0滚/0点，约1261ms返回 partial；完全在下方、预设一滚进入视口：6读/1滚/0点、455ms found；已居中：5读/0滚/0点、437ms found。单样本计时仅证明路径，非发布级性能。最终修正候选在实际公开桥上旧54/54保持、新55/55：native down10/10、native up10/10，每次恰好一次模拟原生定位动作、0点击；native未广告且已有pointer10/10正确停在partial、0派发；25项固定参数/预算/反向/已观测重复/缺动作/unknown/无变化/换presenter/容器重建/隐藏同名/目标消失/并发快照/截断/只读重取/unsupported双微任务竞态/空重叠Scroll presenter/旧snapshot及单次新snapshot重复、provider复用同一snapshotId但并发换token、最后已接受树被并发新树替换等正负控。独审复现同路径不同真实容器、校正后隐藏同名与unsupported后指针竞态，均按最终方案修正（没有将新增定位成功建立在额外的指针派发上）。Node --test 三套并行约38.86s（含旧长列表等）；增加只发生在特殊 opt-in 露边且方向一致的分支，不能称实机提速。

## P1 下拉和 P2 同应用浮层：已有路径的验证，而非新工具

保留已存在的 `listActions`、`performAction`、`waitForTree`。新 `selection-outcome.test.mjs` 26/26：inline/nestedList 2种合成树型，各10次模拟独立业务值提交成功（恰好一次 Select，非目标同应用窗无业务值变化），各3种负控（同名歧义、高亮但未提交、未知回执），内联非目标的帮助文本同名不会混作真实控件名。不得将 ComboBox 加入批量 `setValue`，不得把高亮或 dispatched 当作业务完成。合成接收器不等于真实 WPF/Chromium 或官方授权执行。无新增生产接口。

现有 popup 实际行为协议与原生无输入绑定回归 29/29（原27＋2）；新增一项10次同应用同名浮层测试：基于 owner 列表、明确 target popupWindowId、capture 与单次后台 click，在 mock 独立接收器核目标值一次修改、非目标值与事件均为0。第二新增为关闭后同名新句柄，旧ID不可见即拒绝，0派发。原生 helper 不改、含旧真实 helper 的无输入参数和绑定负控。此证据是实际工具入口兼合成业务接收器，不是实机点击。owner 链是定位事实而非授权，保留明确绑定与独立真实回读流程。

## 交付约束

具体改变为 `src/virtual-list.js`、`kernel/cua/lib/bridge.js`；现有 Computer Use skill 一句602→555，guidance一句549→541，合计-55 UTF-8 bytes（非 token/价格）。新增脚本 `scripts/virtual-list-edge-correction.test.mjs`、`scripts/selection-outcome.test.mjs`，原 `scripts/popup.test.mjs` 只加两项测试。保持原顶级工具和现有对象方法数；共享/独立PTC原授权、官方revocation/系统输入约束、原输入二进制、视觉、并行写边界均不改。

实际整合时仅在最新 `scripts/verify.mjs` 的既有 virtual list + rich edit 检查的 `['virtual-list.test.mjs', 'rich-edit.test.mjs']` 数组中追加新2脚本，仍用既有 Node --test 并行入口，不覆盖市场/其他外来修改。README、PROJECT、CHANGELOG精确补述该分支和上述实机边界（保留现有未发布 1.0.0 与市场0.10.10），`kernel/UPSTREAM.md` 的 bridge 差异段增补作为 facade-only 扩展，不改官方来源。Computer Use skill 已按实际能力更新，不改变官方安全契约。不得宣称因这个候选的离线检查已有任何真实页面点击或业务成功。
