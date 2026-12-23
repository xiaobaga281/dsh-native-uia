# 模型注入提示统一英文（2026-12-22）

## 为什么之前注入的是中文

`src/toolkit/prompt.js` 里的 `SAFETY` / `VISION` / `OCR` / `SCREEN` / `POPUP` / `MULTI_STEP` / `SINGLE_STEP` / `POINTER` / `MEMORY` / `PTC` 都是直接写死的中文字符串；`registerYupingPrompt()` 把动态生成的 `hint`、跨应用 `parallelInput` 提示也拼成中文。`computer-use:yuping-enhancements` 的 `text(context)` 没有语言分支或本地化层，所以无论宿主语言是什么，注入给模型的内容始终是中文。

## 本次改动

- `src/toolkit/prompt.js`：所有固定常量、动态 `hint`（pointer 启用提示）和 `parallelInput` 提示改为英文。含义保持一致：授权范围、不可信数据、只读/急停/高危确认、禁止替用户确认、未知结果不重放、稳定等待/像素变化/OCR/截图/弹窗/后台鼠标/记忆等约束未删减。
- `kernel/cua/assets/computer-use.md`：标题由 `# YuPing (御屏) — Acting on the user’s computer` 改为 `# YuPing — Acting on the user’s computer`；其余正文原本就是英文，未改行为内容。
- 同步测试：
  - `scripts/token-budget.test.mjs`：改为检查英文关键约束；新增 5 组渲染结果与 `computer-use.md` 的 CJK 禁入断言。UTF-8 字节上限沿用原值；因英文比中文需要更多 UTF-16 代码单元，UTF-16 字符上限按新英文基线重定（full 2100、parallel 2500、noBatches 2000、noPointer 1800、findOnly 900）。
  - `scripts/token-prompt-memory.test.mjs`、`scripts/pointer-hub.test.mjs`：提示断言改英文短语。
  - `scripts/verify.mjs`：技能标题断言同步英文标题。
- 文档：`README.md` 候选改动和 `docs/0.10.10/generic-enhancement/README.md` 的预算记录已同步。

## 审计：是否还有其他“注入的中文”

- 全仓库 `systemPrompt.section` 注册点：御屏只有 `src/toolkit/prompt.js` 一处；`kernel/cua/lib/guidance.js` 原本就是英文（CJK=0）。
- `kernel/cua/assets/computer-use.md`：改动前仅标题含 `御屏` 两个汉字；已改为纯英文标题。
- `kernel/cua/lib/index.js` 的中文行是**本地化授权确认卡/错误文案**（例如“允许智能体自动操作此应用吗？”），不是 system prompt，保留原文。
- `src/index.js` 的中文主要是设置项描述、日志、动作中文名等面向用户的界面/回执；`src/toolkit/tool-visibility.js` 的中文是工具返回的错误文本，不是注入提示；均未改，避免改变用户可见文案。
- `src/toolkit/prompt.js`、`kernel/cua/assets/computer-use.md`、`kernel/cua/lib/guidance.js` 当前 CJK 行数均为 0。

## 验证

- `node scripts/token-budget.test.mjs`：PASS。
  - full utf16=2043≤2100，utf8=2043≤2400
  - parallel utf16=2401≤2500，utf8=2405≤2700
  - noBatches utf16=1993≤2000，utf8=1993≤2000
  - noPointer utf16=1780≤1800，utf8=1780≤2100
  - findOnly utf16=857≤900，utf8=857≤1300
  - `computer-use.md` utf16=6296，utf8=6306
- `node scripts/token-prompt-memory.test.mjs`：PASS（作用域提示、记忆隔离、英文安全前缀）。
- `node scripts/pointer-hub.test.mjs`：85 passed, 0 failed。
- `DSH_UIA_QA_ASAR=D:\DSH\resources\app.asar node scripts/verify.mjs`：**75 项通过，0 项失败**（2026-12-23 追加指针同步回归后，见 `verify-after.txt`）。
- `git diff --check`：通过。

## 限制（已由下节重启实测解除）

- 代码与渲染测试阶段曾受“运行中的 DSH 尚未重启/重载新 `prompt.js`”限制；该限制已由下节 22:46–22:47 的实际注入确认解除。
- 只统一了**模型注入提示**；工具返回、设置界面、授权确认卡等用户可见中文按原产品语言保留。

## 重启后实际注入确认（2026-12-22 22:46–22:47）

- 新 DSH 进程启动时间 22:45:31–22:45:47，晚于 `src/toolkit/prompt.js` 的 22:35:39 写入时间，确认加载了新提示。
- 新会话的 `computer-use:yuping-enhancements` 系统提示实际为英文；依次加载 `base`、`vision`、`pointer`、`popup`、`memory`、`desktop` 能力后，实际注入的 SAFETY、VISION、OCR、SCREEN、POPUP、MULTI_STEP、POINTER、parallelInput、MEMORY 各行均为英文。例：`YuPing: only operate session-authorized windows...`、`Execution preference (multi-step)...`、`computer_mouse: create a pointerId...`、`App memory: search computer_note / computer_recipe...`，无中文、无 CJK 残留。
- 静态复核：`src/toolkit/prompt.js` CJK=0；`kernel/cua/assets/computer-use.md` CJK=0；`kernel/cua/lib/guidance.js` CJK=0；5 个 tool 文件的 112 条 tool/parameter description 中 CJK=0。
- 仍有中文的仅是 `src/guard.js` 的确认卡选项、`kernel/cua/lib/index.js` 的本地化授权提示/错误、`src/index.js` 的设置日志及工具返回文案——这些不是注入到模型的 system prompt，保留原样。
