# 御屏 · dsh-native-uia

给 DeepSeek Harness（DSH）桌面端加 **Windows 原生 computer-use**：以 UI Automation 控件树为主观测通道，纯文本模型就能看懂并操控桌面；动作后台投递（默认不动鼠标、不抢焦点），一次调用批量执行、逐步校验，成功的批次自动存成可回放配方。当前版本 **0.4.1**。

- 运行要求：Windows 10/11（UI Automation 客户端走 .NET Framework，由 PowerShell 5.1 承载），DSH 桌面端，Node ≥ 18。
- 组成：`src/`（DSH 插件主进程：工具定义、策略、状态、面板服务）、`worker/`（两个 PowerShell 进程：`uia-worker.ps1` 观察与投递，`indicator-server.ps1` 屏幕指示层）、`client/`（面板）、`scripts/`（闸门与回归）。

## 1. 能力一览（21 个工具）

| 域 | 工具 | 做什么 |
|---|---|---|
| 观察 | `computer_windows` | 列出顶层窗口（windowId、标题、矩形、前台标记） |
| | `computer_snapshot` | 读窗口的 UIA 树，只回可操作元素与短 ref（e1、e2…）；`depth` 浅扫、`maxNodes`、`compact` 紧凑 |
| | `computer_find_text` | 在窗口的名称/值里按子串找元素，回 ref |
| | `computer_parse` | 控件树 + OCR 合并成带坐标的文字描述（Canvas/游戏兜底） |
| | `computer_capture` | 窗口/屏幕截图（PNG，可裁 `region`） |
| 动作 | `computer_act` | 对一个 ref 做一个 UIA 动作：invoke / set_value / toggle / select / expand / collapse / scroll_up / scroll_down / focus / text_append；可选 `verify` 校验 |
| | `computer_run` | 批次：先 `prepare_batch` 逐段校验（ref 是否仍有效、元素是否可用），再 `commit_batch`；`lazy` 逐段解析；重复看门狗（3 次落空 / 4 次重复即停） |
| | `computer_wait` | 等元素出现/消失、名称/值变化、启用状态、窗口出现/消失/标题变化 |
| | `computer_resolve_window` | 按 windowId / pid / 标题 / 正则 / 类名解析窗口 |
| | `computer_replay` | 按名字回放已保存的配方（`names:"list"` 列出） |
| 指针/键盘 | `computer_click` | 点击：左/右/中、双击/三击、修饰键、按压时长 |
| | `computer_drag` | 按下—拖动—释放 |
| | `computer_scroll` | 滚轮：方向、格数、修饰键 |
| | `computer_type` | 输入文本（≤ 4000 字）：键盘逐键或剪贴板粘贴（多行/非 ASCII） |
| | `computer_key` | 组合键（如 `ctrl+s`、`alt+tab`），可重复、可按住 |
| | `computer_mouse` | move / down / up / position |
| 生命周期 | `computer_launch` | 启动应用：`app`（路径 / Windows 目录 / 应用执行别名 / App Paths / PATH / 开始菜单快捷方式）、`msAppAlias` 或 `uri` |
| | `computer_close` | 只关闭本插件启动的窗口（含确认对话框） |
| | `computer_window` | activate / restore / minimize / maximize / move / resize |
| | `computer_clipboard` | read / write / clear；read 只在本轮自己按过 ctrl+c 后放行 |
| | `computer_done` | 收尾：`summary`、`outcome`（done / blocked / failed）、`reason`、`note` |

ref 属于一个窗口的一次 revision：新快照使旧 ref 失效；批次里的 ref 都来自同一 revision。

## 2. 工作方式

**观察优先，像素兜底。** 大窗口先 `depth=4-5` 看骨架，再按 `controlType` / `nameContains` 过滤或加 `depth`/`maxNodes` 深挖；没有 UIA 的 Canvas/游戏走 `computer_parse` + 像素坐标。`computer_act` 默认后台投递；`pointerMode=auto` 时元素不支持 UIA 动作才落到真实光标点击，`foreground` 模式全部像素投递。

**批次先校验再执行。** `computer_run` 的每一步在 `prepare_batch` 里走同一套定位阶梯（strict → automationId → 归一化名称 → 显式子串），回 `matchedBy/score/degraded`；`lazy:true` 逐步在执行时解析；重复看门狗停死循环。全部通过的批次以 `goal` 为名存入配方（`~/.dsh/native-uia/recipes/`，保留 50 条），`computer_replay` 按名回放，参数可覆盖。

**应用笔记。** `computer_done` 的 `note` 写进 `~/.dsh/native-uia/notes/<app>.json`，下次对该应用的观察回话里注入（上限、去重、清洗）。

**租约与收尾。** 每次工具调用续租约（默认 300 s，`DSH_NATIVE_UIA_LEASE_MS`）；工具调用静默 20 s 自动收尾（`DSH_NATIVE_UIA_IDLE_MS`）；Esc 随时停止本轮，停止后 1.5 s 内拒绝继续投递。

## 3. 策略边界

只有两态：放行 / 硬拒，没有交互式确认。

- 硬拒类别：`shutdown`（关机/重启/注销及其程序名）、`exit`（退出应用、关窗口、Alt+F4、窗口关闭按钮）、`delete`（删除/清空类）、`loop`（看门狗）、`shell`（命令行与脚本宿主）。拒时回 `[已拦截 <工具>]` + 原因 + 替代建议。
- 键盘硬拒：`win+l`、`alt+f4` 及关机组合键。
- `computer_launch` 拒收 `shutdown / logoff / taskkill / psshutdown / restart / poweroff.exe`，以及解释器族：`cmd / powershell / pwsh / wscript / cscript / mshta / rundll32 / regsvr32 / reg / wsl / bash / wt / conhost / taskmgr / msconfig / mmc`。没有这一条，前面每一张表都能被一行命令行绕过去。
- `computer_close` 只关本插件 `launch` 出来的窗口。
- **这不是沙箱**：拒收靠名字表，可被改名的程序或命令行绕过。
- 只读观察模式：`DSH_NATIVE_UIA_READ_ONLY=1`，所有投递类命令在 worker 咽喉点拒绝，观察命令照常。

## 4. 指示层

屏幕顶部居中一颗 **172×44 DIP** 的胶囊（黑壳 / 石墨银两种氛围光，深黑 / 声波 / 标块 / 反白四种样式），四态 `observe → act → verify → done/blocked/failed` 常驻显示；壳上画银色 DSH 鲸鱼，尾鳍 20° 蒙皮摆尾；壳底缘内侧一层薄雾（fBm 密度场两层，可在面板关掉）；四边一条渐变边缘光随阶段呼吸；`act` 阶段指针跟一圈光晕。

指示层是独立进程，坏掉只降级为日志，不影响桌面动作。实测帧率受 `AllowsTransparency` 分层窗限制，约 10 fps。

调参（环境变量，物理像素）：`DSH_INDICATOR_RENDER_MS`（33）、`PULSE_MS`（2400）、`RING_PX`（26）、`HALO_PX`（16）、`HALO_ON`（1）、`PILL_TOP_PX`（24）、`IDLE_MS`（120000）、`STOPPED_MS`（1200）、`PUMP_MS`（250）、`RENDER_HOOK`（0）。

## 5. 安装与配置

```powershell
# 在本目录
npm run install-plugin   # 把本包注册进 ~/.dsh/profiles/desktop/package.json（bundles + dependencies），留时间戳备份
npm run status           # 查看 bundle / dep / panel 状态
npm run uninstall-plugin
```

运行时选项写在 `~/.dsh/native-uia/settings.json`：`pointerMode`（auto / foreground / background）、`theme`（brand / graphite）、`style`（orb / wave / mark / inverse）、`mist`（true / false）。面板（插件详情页的「御屏」配置块）可切换投递方式、氛围光、胶囊样式、薄云，并显示监听 / 只读 / 租约 / 空转四行事实；改完立即生效并持久化。

本机服务：`http://127.0.0.1:3099`（`/api/summary` 轮询、`/api/action` 的 mode / theme / style / mist / kill），只答 JSON。

## 6. 验证与打包

```powershell
npm run check                         # 静态闸门 85 项：解析、策略、契约、外观不变量、工具与 worker 能力对齐
node scripts/check-lease.mjs          # 租约 / 空闲自熄 / Esc 停止（不起桌面）
node scripts/smoke.mjs                # worker 启停与 ping
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/regression-worker.ps1   # 定位阶梯（mock 树）
node scripts/regression-tools.mjs     # 工具面回归
node scripts/regression-quality.mjs   # 渲染质量
npm pack                              # → dsh-native-uia-0.4.1.tgz
```

真机脚本（会动桌面）：`verify-live.mjs`、`verify-live-clipboard.mjs`、`verify-live-style.mjs`、`bench-live.mjs`、`verify-locator.mjs`、`verify-capture-scale.mjs`。

## 7. 已知边界

- 指示层约 10 fps（分层透明窗），慢速动画台阶感明显。
- 批次步骤只能是 UIA 动词；打字、按键、拖拽、右键要单独调用指针/键盘工具，且 `click / drag / scroll / mouse` 只接坐标不接 ref。
- 快照只回一个 `value`，不单独显示 Toggle / Expand / 选中 / 范围 / 滚动状态；只走 ControlView；虚拟化列表只扫已物化节点。
- 拒收表是名字表，不是沙箱。
- 剪贴板写入会覆盖用户当前剪贴板。

## 8. 变更记录（压缩版，细节见 git）

- **0.4.1**　收口 0.4.0 未提交的部分并清掉旧层残留：删除 `src/confirm.js` 与 worker 的 `Cmd-Confirm`、`confirm` 分类与 `confirmTimeoutMs`（策略只剩放行/硬拒）；`computer_launch` 新增解释器族拒收（`shell` 分类）；删掉无人调用的 `@deepseek-ai/dsh-typert-protocol` 宿主通道（面板一直走回环接口）；去死状态 `visionRoute`/`remoteChannel`、`STYLES.compact`；配方淘汰改按时间戳（原按文件名字典序会删掉较新的配方）；`ACT_VERBS` 不再声称 RangeValue 可 act；README 重写为现在时说明；测试夹具补 `ensureArmed`，确认层用例改为“已武装即投递 / 未武装不过 worker”。
- **0.4.0**　权限正规化：首次投递经宿主 `userQuestions` 请求授权，停止归 Esc。胶囊定稿 172×44 DIP，鲸鱼 20° 摆尾，薄烟密度场（可开关）。`src/tools.js` 拆成 `src/tools/{runtime,format,ocr,recipes}.js` + `defs/{observe,act,pointer,lifecycle}.js`；worker 正文拆进 `worker/lib/01–10`。动作面补齐：点击修饰键 / 三击、鼠标按住、按键重复与按住、滚轮修饰键、区域裁切、滚动到可见、窗口状态、lazy 逐段、窗口等待、卡死检测。应用笔记、剪贴板门。
- **0.3.1**　宿主侧行名改为包名 `dsh-native-uia`，删除 `./desktop` 导出与 `locale/desktop/`（修复详情页面板空白）。
- **0.3.0**　前端收口：删本地控制页 `web/control.html`、`/api/stream`、`/api/screenshot`、`store.screenshot`；服务只答 JSON；面板搬进插件详情页。
- **0.2.0**　首个公开版本：UIA 快照 / 后台投递 / 批次校验 / 配方 / 策略。
