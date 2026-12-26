# 御屏私有窗口动画助手

原上游：`@deepseek-ai/dsh-cua-animations` 0.4.0-alpha.1（本机 DSH 安装 ASAR 中的 MIT 源）。此目录是 **御屏私有派生视觉助手**，不是原厂签发二进制或原生输入内核。原始 34 文件摘要及私有四处视觉源码补丁见 `upstream-stock-source-sha256.json` / `upstream-visual.patch`；原始安装和不可修改的 CUA 输入内核均未写入。

## 可复现构建

Windows x64、.NET Framework 4.8、C# 14.0，使用官方 portable .NET SDK 10.0.405（源 URL 与完整官方 SHA512 见 build-evidence.json）。不需要安装全局 SDK。保留当前私有 NuGet packages.lock.json（本次明确升级安全补丁至11.0.1、原厂锁摘要仍可核），强制锁定还原、仅 NuGet 官方源，审计保持开启及覆盖传递依赖。例：在 PowerShell 中以本目录为当前目录，令 `$dotnet` 指向经校验的便携 SDK dotnet.exe，`$scratch` 与 `$output` 指向项目之外的独立临时构建目录：

```powershell
& $dotnet publish ./native/windows/animator/CuaAnimator.csproj -c Release -p:PlatformTarget=x64 -p:RuntimeIdentifier= -p:EnableWindowsTargeting=true -p:RestoreLockedMode=true -p:NuGetAudit=true -p:NuGetAuditMode=all -p:RestoreSources=https://api.nuget.org/v3/index.json "-p:AnimatorBuildRoot=$scratch/" --output $output
```

私有测试项目 `native/windows/silk-fixture/SilkFixture.csproj` 链接实际生产源，采用同样的锁与 SDK 命令；运行构建的 yuping-silk-fixture.exe 时只传一个独立输出目录，生成真正离屏 WPF 材质图并执行协议/状态/高 DPI fixture。没有可见目标窗口、屏幕截图或输入派发。原包的 upstream tests 引用了安装包中不存在的 native/tests/fixtures/window-border-pixels.csv，故不把不完整的 upstream 测试工程与解决方案作为交付工作流；上游生产源原样构建已单独验证。

## 私有变化

- WindowHint：160×32 DIP，距目标窗内底14 DIP；深黑（月白冷银）与反白（灰乌云）双主题均内置静态烘焙 1:1 IndSmoke 三层反相薄云与底缘弧形焦散，配合纯净无外圈微呼吸箭头/暂停双条、DSH 状态文案与 1:1 像素锁定内文柔光淡入（200ms 壳体交叉淡入 + 240ms 内容微亮）。透明合成由可复用 160×32 软纹理和向量轮廓/WPF 字体组成；活动/过渡才 30fps，暂停/隐藏/退休立即停表。
- WindowFeedback：原 Surface/Presence 权威持有者驱动展示，原版10秒胶囊隐藏改为私有持续持有期间可见；原边框/TargetWindow/Presence/输入权限及派发不变。显示延迟为纯视觉最多3500ms（首段飞丝由御屏视话桥决定），暂停、隐藏/不可用、持有者退出/到期/减动效取消；旧deferRevision、owner、HWND、PID不能触发晚显示。仅当前有效最后一窗的已显示真实壳盒可供回流，不是业务成功证明。
- Instruction / Animator：保留上游原命令，新增仅私有视觉字段/命令和可验证只读presence快照。actual bounds 为全局物理像素，visible 代表native提示窗口显示而非物理屏幕无遮盖的证明。WDA、无焦点、穿透、原GPU边框与原pointer代码未改。

## 证据与限制

实际官方原样源码34/34哈希复核、SDK SHA512 校验、原始锁22个依赖逐一核元数据contentHash、原签名nupkg原始SHA512及源URL，本次私有补丁仅更换正式构建的EXE及四个升级DLL（另14个非EXE运行载荷与原样构建字节同）。最新离屏/合成记录见 fixture-result.txt 的 PASS_TOTAL，运行 node scripts/artifact-report.mjs 从仓库根目录核对；不等于真实用户窗口验收或物理渲染上屏同步。x64之外未在此机验证新私有助手，采用原有官方回退。

安全补丁：原厂 System.Text.Json 11.0.0 的两项 NU1903 警告（GHSA-jhxf-6qff-p2jg / CVE-2026-128145；GHSA-mr7c-36pq-2g89 / CVE-2026-136570）均对应微软修补版11.0.1。用户授权仅私有视觉助手升级 System.Text.Json 至11.0.1，满足其锁定最低要求的三项传递依赖 Microsoft.Bcl.AsyncInterfaces、System.IO.Pipelines、System.Text.Encodings.Web 同步11.0.1；其余18项锁内容完全不变，四个新nuget包官方作者/仓库签名都验证通过。两项目官方源 restore 和 locked publish 都未报告NU警告，dotnet list package --vulnerable --include-transitive 的机器可读报告无漏洞条目。具体锁差异和证据见 dependency-security.patch 与 build-evidence.json。原厂已安装动画helper、御屏仍按上游原样嵌入的CUA输入helper可能仍含11.0.0，本次未修改它们；不是所有运行时均无风险的宣称。

视觉状态时序：暂停 550ms，恢复 520ms。真实输入不等待该时序。旧版/新版离屏黑色静态样本像素一致；反白动态样本最大单通道差5/255（分别采样的动画相位），详见 build-evidence.json；独立固定相位复验另计。

upstream-package.json 保留原厂 npm 元数据原始字节及上游摘要，只供来源参考，未作为嵌套可发现插件；原厂 native/build.mjs 及 Windows 直接 .csproj 锁定构建均不读取该 npm 元数据。实际复现需采用上列直接 .csproj 命令（不需要 npm 构建）。

私有安全升级仅4个项目/锁文件相对V4变化，22个被封存源码/资产原字节相同。两项目使用相同22项锁，源码和实际产物均已重新验收。实际依赖 System.Text.Json.dll 产品版本11.0.1、程序集版本11.0.0.1。再次审计可用 dotnet list package --vulnerable --include-transitive --source https://api.nuget.org/v3/index.json。原来批准的视觉时序及原生输入边界没有改动。

## Private visual revision `0.4.0-alpha.1-yuping.3` — normal return handoff

An explicit `clear.returnVisual: true` (normal completion only) releases all business owners immediately. If the last previously visible native pill is still the exact current HWND/PID/frame/DPI and no other holder remains, only the non-interactive neutral glass remains for at most 300 ms; its status text, pointer and active animation are already gone. The single `returned` snapshot carries `returnRevision`; `hide-return` validates owner (`PID:HWND`), window, PID and revision, and removes the retired visual only. A new owner, an active-owner revocation/clear-window, non-normal/reset clear, target invalidation (hidden/cloaked/minimized/moved/DPI change), reduced motion or timeout cancels the visual safely. The normal-clear owner is already retired; its neutral shell has the same hard 300 ms bound and no business/permission/input hold.

The current locked portable SDK offline build used the already verified package cache (`RestoreLockedMode=true`, `NuGetAudit=false`); dependency files and all runtime dependencies except the private EXE remain unchanged. Prior online NuGet/security verification is historical and retained in `build-evidence.json`, not rerun or re-claimed. The private fixture records 87/87 actual offscreen/pure assertions; the preceding 61-check result is archived inside the evidence JSON. No actual desktop pixels or user windows were captured.

The final 300 ms guard is a hard maximum, not a fixed wait: a matching first-material-frame ack removes the neutral shell immediately. The earlier 200 ms trial was too tight for observed cold isolated dispatcher handoff (205.6/213.9 ms from completed turn). The offline fixture asserts 299 ms valid and 300/380 ms expired. No business latency change.

## Private visual revision `0.4.0-alpha.1-yuping.4` — 1:1 IndSmoke bottom capsule

`WindowHint.cs` replaces the prior wave/halo interior with static-baked three-layer counter-phased `IndSmoke` mist (`256×20`, seeds `7309/4421/9157`, 43s/19s/29s counter-phased drift plus lateral feathering and curved rim caustic), removes the pointer outer ring in favor of calm opacity breathing, and adds a soft `240 ms` `CubicEase` (`Opacity 0→1`, `Scale 0.97→1.0`) entrance that resets immediately on static mode or retirement. All `0.4.0-alpha.1-yuping.3` 300 ms bounded return-handoff contracts and NuGet `packages.lock.json` pins remain unchanged; offline locked rebuild with portable `.NET SDK 10.0.405` (`RestoreLockedMode=true`) passes `87/87` `SilkFixture` checks (`fixture-result.txt`).

## Private visual revision `0.4.0-alpha.1-yuping.5` — pixel-locked cross-dissolve bloom

`WindowHint.cs` keeps `pillScale` locked at `1.0` during animated entrance (`200 ms` `CubicEase` `pill.Opacity 0→1` plus delayed `50 ms` `240 ms` `row.Opacity 0→1` inner bloom) so the condensed incoming silk glass shell cross-dissolves pixel-aligned onto the native capsule with zero border jump. All lockfiles and `87/87` offline `SilkFixture` assertions continue to pass (`fixture-result.txt`).

## Private visual revision `0.4.0-alpha.1-yuping.6` — optical left/right icon symmetry

`WindowHint.cs` left-aligns `runIcon`/`pauseIcon` inside a tightened `iconSlot` (`16.5 DIP` full / `12 DIP` compact), shifts the `Glyph(true)` pause bars optically flush at `x = 0.25 DIP` (matching the pointer arrow edge), and tightens `row.Margin` from `16` to `15 DIP` (`1 DIP` border + `15 DIP` margin = `16 DIP` symmetric inset on both sides). Offline locked rebuild with cached portable `.NET SDK 10.0.405` (`RestoreLockedMode=true`, `NuGetAudit=false`, all 18 NuGet DLLs and `packages.lock.json` untouched) passes `91/91` `SilkFixture` assertions (`fixture-result.txt`), including 200% DPI horizontal ink symmetry (`dark-running`: `L=16.00/R=16.00`, `dark-paused`: `L=16.50/R=16.50`, `inverse-running`: `L=16.00/R=16.00`, `inverse-paused`: `L=16.00/R=16.50`).

## Private visual revision `0.4.0-alpha.1-yuping.7` — 60fps GPU mist layers & cross-window relay

`WindowHint.cs` replaces the 30fps per-frame CPU pixel loop and `WriteableBitmap.WritePixels` upload with pre-baked frozen `256×20` `IndSmoke` tile brushes scrolled via shared GPU `TranslateTransform` layers at 60fps (`timer.Interval = 1000/60`), only updates `DropShadowEffect.Color` when the computed color changes, adds transition-only icon micro-bounce (steady/static scale strictly `1.0`), and exposes `SetCrossFadeOut`. `WindowFeedback.cs` enables pixel-locked subtle rise entrance when showing a hidden hint and smoothly cross-fades outgoing hints during `Stage.Fading`. Offline locked rebuild with cached portable `.NET SDK 10.0.405` (`RestoreLockedMode=true`, `NuGetAudit=false`, all 18 NuGet DLLs and `packages.lock.json` untouched) passes `94/94` `SilkFixture` assertions (`fixture-result.txt`).
