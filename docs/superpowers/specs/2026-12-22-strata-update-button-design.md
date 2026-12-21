# Strata 面板「检查更新」按钮 — 设计

日期：2026-12-22 · 状态：已获用户口头批准（对话内）

## 意图

用户在 CLI-desk 的 Strata 面板里手动检查 Strata 引擎/Control 的更新，并自行决定是否更新。不自动检查、不自动更新。

## 背景（已核实）

- `strata update --check --output json` 只读签名 feed（GitHub Releases，需代理），几秒返回结构化 JSON：`shape_engines[]`（模型引擎，如 Qwen4-35B-A3B）、`control{installed,offered,status}`、`app`、`serving[]`。
- `strata update --yes --stop-model --start-again --output json` 为脚本化全流程：下载期间继续服务、需要时干净停模型、按原配置自动重启。
- Strata 终端版 CLI：`%LOCALAPPDATA%\Strata\terminal\current\bin\strata.cmd`（services.js 已有同目录的 STRATA_PY）。
- 当前会话的模型就服务在 Strata 上（端口 8080）；更新若停模型会中断当前对话——UI 必须明示。
- 面板由 `svcPoll` 每 2s 整体重绘（`strataPanelHTML`），临时 UI 状态必须走数据层，不能存 DOM。

## 方案（用户已确认）

两步全手动：

1. **检查**：Strata 面板头部加「检查更新」按钮 → 主进程 spawn `strata update --check --output json`（Clash 服务在跑时注入 `proxyEnvFor` 代理环境变量；超时 90s）→ 结果存入主进程状态，随 `svcDetail('strata')` 下发，面板渲染结果卡片：模型引擎（installed/offered/status）、Control（installed/offered/status）。App 行不展示（用户用终端版）。
2. **更新**：仅当有可用更新（`control.status === 'available'` 或任一 shape engine `status !== 'current'`）时显示「立即更新」按钮 → 点击弹 `dialog.showMessageBox` 确认，警告"更新若需停模型，当前对话会中断" → 确认后 spawn `strata update --yes --stop-model --start-again --output json`（超时 30 分钟），运行期间面板显示"更新中…"并禁用按钮，输出尾部随轮询展示，完成/失败后显示结果。自动重启失败时，面板既有「启动」按钮兜底。

### 取舍记录

- 更新走 Strata 自带 `--stop-model/--start-again` 而非「CLI-desk 停止→更新→启动」：下载期间不停服、停机最短、按原配置拉起；代价是重启路径独立于 manager，失败靠面板「启动」兜底。
- 不做：自动/定时检查、桌面 App 版本管理、回滚 UI（`strata components rollback` 命令行可用）。

## 实现落点

- `src/services.js`：新增 `STRATA_CLI` 常量与 `runStrataUpdate(args, { env, timeoutMs, onOutput })`（spawn cmd.exe /c strata.cmd，收集 stdout，返回退出码+输出；纯 CommonJS、可注入，配 node --test 测试）。
- `src/main.js`：更新状态机（idle/checking/checkResult/checkError/updating/updateOutput/lastResult）+ 两个 IPC：`strata:updateCheck`、`strata:updateRun`（run 先查 busy 守卫提示？——不，确认框已含警告；run 期间拒绝重复触发）。
- `src/renderer/app.js`：`strataPanelHTML` 渲染更新区（按钮+结果卡片+状态），`bindSvcButtons` 绑定；确认框文案含中断警告。
- `src/preload.js`：暴露两个 API。

## 约束

- Windows only（Strata 服务本身由 CLI-desk 在 Windows 上管理；非 win32 面板按钮隐藏）。
- 代理仅在 Clash `state === 'up'` 时注入；Clash 没跑时 feed 拉取会失败，把错误原样显示在面板。
- 不改动现有启动/停止/门禁逻辑。