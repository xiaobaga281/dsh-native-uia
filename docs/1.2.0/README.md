# 御屏 1.2.0 发布记录

2026-12-30 在 Windows x64 与 DSH 0.4.0-rc.2 上验证并发布。GitHub Release：[v1.2.0](https://github.com/xiaobaga281/dsh-native-uia/releases/tag/v1.2.0)；npm 暂未发布，DSH 插件市场以固定 Git 提交作为安装来源。

## 包与源码

从最终发布工作树执行 `npm pack --ignore-scripts`。将解包后的路径集合与 `package.json` 的发布清单比对，再逐个文件比较字节。__PACK_FILES__ 个文件全部一致。仓库资料、测试日志和临时缓存均未打包。

| 项目 | 结果 |
| --- | --- |
| 文件 | `dsh-native-uia-1.2.0.tgz` |
| 压缩包大小 | __PACK_BYTES__ 字节 |
| SHA-256 | `__PACK_SHA256__` |

## 验收结果

| 检查 | 结果 | 关键观察 |
| --- | --- | --- |
| 源码发布检查 | __SRC_PASS__/__SRC_TOTAL__ | 含 `DSH_UIA_REQUIRE_TRACKED=1`、JS/MJS 语法检查、宿主依赖与原生清单检查 |
| 解包后独立检查 | __UNPACK_PASS__/__UNPACK_TOTAL__ | 不依赖 Git 元数据，使用本机 DSH 0.4.0-rc.2 运行时 |
| 官方原生助手 | 已核对 | 内核沿用 rc.2 原生制品（构建 327753d5）；`node scripts/cua-helper-manifest.mjs --check` 复核 30 个文件 |
| 自研 Windows 助手 | 已重建 | `wgc`、`ocr`、`popup`、`pointerhost` 随包更新，通过能力标志协商保持旧版本兼容 |

## 主要变化

- 增强 `wgc`、`ocr`、`popup`、`pointerhost` 自研助手：增加 WARP 回退、词行号与有界识别缓存、原生悬停/拖拽修饰键、批量滚动、独立长按和目标复核等能力，并按能力标志与旧助手协商。
- 后台虚拟鼠标在前台模式下继续可用（仅窗口消息，不移动系统光标）；`parallelInput` 单字段上限扩至 4096 UTF-16 单位；`computer_wait` 新增 `anyTexts`、`text_changed`、`includeImage` 与静止画面核验。
- 扩展 `computer_annotate`、`computer_screen`、`computer_popup` 和虚拟列表定位；`window-image` 改为按需常驻、可回收的 Worker。
- 修复审查问题：标注编号与图例一致、`query` 过滤不改号、ROI 坐标补偿、`SOM2` 能力门控、`includeImage` 覆盖全部等待模式、`text_gone` 不回填旧原点、区域 OCR 越界回退与取消清理。
- 指针与列表修复：隔离达到 64 窗口上限后拒绝新写入；无窗口系统输入计入全局协调；旧助手长按并行仅在声明 `independentHold` 时启用；部分失败回执保留 `partial`/`outcome`/`error`；虚拟列表支持横向多步与官方深度/元素上限。
- 清理与文档：移除未识别字段和未使用注入；ASCII 助手暂存使用当前用户私有目录；自研 EXE 暂存按内容 SHA-256 识别并清理旧副本；技能手册恢复完整官方安全与隐私条款。

## 验证边界

- `engines.dsh` 保持 `>=0.4.0-rc.1`；本轮使用 DSH 0.4.0-rc.2 宿主与配套内核验收。
- 自动回归与受控夹具结果不代表任意应用或所有模型场景的成功率；真实验收只在受控窗口与明确授权范围内开展。