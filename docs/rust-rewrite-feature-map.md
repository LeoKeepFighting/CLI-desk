# CLI-desk 功能清单 × Rust 重写映射

状态：草稿（2026-12-23）。用途：改造满意后 Rust 重写时的功能对照与成本评估。
前提假设：① 速览窗网页内嵌（Electron webview 路线）已完成；② agent 任务空间仍走 ego 覆盖路线；③ 重写栈默认按 **Tauri（WebView2）** 评估，纯原生 UI 路径的差异单列。

## 一、功能清单（代码现状，标注来源）

基础盘（upstream 链原有，未逐条核）：
- 终端进程会话：spawn 终端、会话列表、状态栏（main.js「终端进程」「会话列表」）
- 主题 / 无边框窗口 + Win11 系统按钮（titleBarOverlay）（main.js「主题」「窗口」）
- 文件扫描 scanner.js、杂项配置（main.js「配置 / 杂项」）

本会话链新增/定制（据记忆与代码注释）：
1. **速览窗 quicklook**：面板内开网页/本地文件、标签页、最近列表、开始页；网页当前为 ego 顶层窗覆盖贴槽（main.js「速览窗」、renderer/quicklook.js）——**改造中：内嵌化**
2. **agent 窗口自动认领**：ego 任务空间窗口认领成覆盖、后台列表、彻底关闭（main.js「agent 窗口自动认领」）
3. **Clash 集成**：Clash 管理面板（侧边栏 + mihomo 命名管道 API + verge 内嵌服务端点 + 本地状态）、托盘三态、fork 更新端点（编译进二进制）（main.js「Clash」「Clash 管理面板」；记忆：2026-12-22 交付）
4. **自动延迟检测交付**：Rust 后台任务 + 面板展示；管道正则/全量延迟轮询两修复（记忆：2026-12-23 装机验收）
5. **auto-continue / 重启恢复**：脱离重启脚本（WMI）+ 重启后会话自动续接钩子
6. **TUI 注入通道**：消息与回车分 chunk 写的红线协议 + 自动续接两 issue 修复（commit ad9341c）
7. **hindsight 记忆服务集成**：随 CLI-desk 自启、MCP 接入（main.js「后台服务」；部署在 01-apps/hindsight）
8. **额度展示**（main.js「额度」）
9. **文件/图片/文档预览**：renderer files/images/docs.js（main.js「文件预览」）
10. **Strata 手动更新流**：检查→确认→执行（main.js「Strata 更新」）
11. **系统托盘**（main.js「系统托盘」）
12. **自检开关** CCS_SELFTEST（main.js「自检」）
13. 运维侧：start-clidesk.vbs 启动器、cli-desk-restart-detached.ps1 脱离重启（02-scripts）

## 二、Rust 重写映射（Tauri 路径）

| 功能 | Rust/Tauri 做法 | 成本/风险 |
|---|---|---|
| 渲染层 UI（HTML/CSS/JS 全部界面） | 原样复用，WebView2 渲染 | 低；勿在 renderer 加 Electron 专属 API 即可 |
| 终端会话 / PTY / TUI 注入 | `portable-pty` + tokio；分 chunk 注入协议原样搬 | 中；时序红线要在 Rust 侧复测 |
| 速览窗内嵌页 | Tauri v2 多 webview / WebView2 子视图 | 低-中（前提假设已内嵌完成） |
| agent ego 覆盖摆位 | `windows` crate 直接 Win32，取代 ego-helper.ps1 | 中；把已证坑（insert-after-self no-op）写成 Rust 注释 |
| Clash 命名管道 API / verge 端点 | tokio named pipe + axum HTTP server | 中；端点编译进二进制的红线沿用 |
| 自动延迟检测 | 已是 Rust 后台任务，直接并入 | 低 |
| 托盘三态 / 自启 / 更新 | tauri tray / autostart / updater 插件或自写 | 中；updater 签名密钥红线沿用 |
| 额度 / Strata 更新 / 文件预览 | Rust http + 解析 + 喂 WebView | 低-中 |
| 窗口形态（无边框+系统按钮） | decorations:false + UI 自绘按钮 | 低；titleBarOverlay 需自实现 |
| 启动器 / 脱离重启 | Rust 单二进制自重启；vbs/ps1 可退役 | 低；净改善 |
| hindsight 集成 | 外部服务不变，spawn/健康检查改 Rust | 低 |
| 自检 CCS_SELFTEST | Rust 测试/子命令 | 低 |

纯原生 UI 路径（egui/iced/slint）差异：渲染层全部重画（工作量级，非可行性）；内嵌页只能靠 webview crate 绑系统 WebView2 或放弃。

## 三、硬的部分（重写时最容易翻车的前五）

1. PTY + TUI 注入的时序/分 chunk 红线（现有协议靠实测踩出来）
2. Win32 覆盖摆位（Z 序/no-op/裁标题栏那一层坑）
3. Clash verge 内嵌服务端点与 fork 更新器签名红线
4. 托盘三态 + 前台/最小化联动（现在 Follow 线程那套语义要在 Rust 重建）
5. 重启恢复钩子（auto-continue）与新进程模型的配合

## 四、ego-lite 仓库阅读结论（2026-12-23）

- 仓库内容 MIT；**浏览器本体是独立免费二进制、不开源**——不可 fork/重建引擎，只能走外部接口（现状如此，重写后亦如此）
- 桥的能力缺口：ego 的引擎级定制 Snapshot 无现成等价物，二期用 CDP Accessibility/DOM 快照近似；Space 隔离（隐藏 view + 认领）与 code-based 单段式（agent 发 JS 片段一次执行）桥均可等价自建
- 内嵌 view 用独立 session partition：清理状态可独立做，不受 ego "清 cookie 波及整 profile" 的限制

## 五、带不走、要重建的

- Electron 便利件：titleBarOverlay、updater 打包链、preload IPC 模型（Tauri 用 command/invoke 替代）
- Node 生态杂项（如有 npm 依赖深度耦合处需逐个替换）