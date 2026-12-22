# ego 浏览器收进速览窗（agent 专用）— 设计决定

日期：2026-12-22 · 状态：已实施

## 背景与目标

用户用 Edge 上网，ego lite 只给 agent 用。目标：agent 通过 `ego-browser` CLI 打开的页面**只出现在 cli-desk 右侧速览窗里**，桌面上禁止出现任何独立 ego 窗口；用户可以在面板里围观 agent 操作。

## 已验证的关键事实

- 速览窗网页预览本来就是 ego：`ql:openWeb` 启动 `ego.exe --app=<url>`，`ego-helper.ps1` 把它 attach 成子窗口粘在面板上。
- agent 的 `ego-browser` CLI 与速览窗连的是**同一个 ego 实例**（CLI-desk 内置的 `ego-lite/Application/ego.exe`）。
- agent 的每个 task space = **一个初始隐藏的顶层 ego 窗口**（标题=空间名）；空间内多页面是同窗口的标签页，不开新窗口。
- `task.finish({keep:[]})` 后 ego **自己销毁窗口** → "任务完成自动释放内存"是 ego 自带行为。

## 决定（经用户确认）

1. **自动认领 watcher**（agent 侧零改动，不写进 skill/约定）：main.js 每 1.5s 调 `ego-helper findfree`（新增命令：列出未被认领的 ego 顶层窗口，**含隐藏窗口**；排除 helper 自己 open 未 attach 的 `pending` 和已 attach 的 `managed`），发现新窗口就 attach 成子窗口并发 `ql:event {type:'adopted'}`，渲染进程默默加标签——**不抢焦点、不弹面板**。
2. **agent 标签**：🤖 图标（新增 `bot` icon）+ 左侧 clay 色条，标题=空间名（窗口标题）。
3. **× 语义**：agent 标签 × = 仅隐藏窗口进"后台列表"，不杀任务；超限淘汰先用户标签、agent 标签最后（也只隐藏）；窗口被 ego 销毁（gone）时直接移除标签、同步清后台列表。
4. **后台列表 = 变体 C**：标签行最前面的 🤖 角标（有后台窗口才出现，数字=个数），点开浮层列表、可"恢复"。（对比过变体 A 开始页区块 / 变体 B 顶栏下拉，原型见 04-temp，用户选 C。）
5. **删除**速览工具栏「在完整 ego 窗口打开」「弹出成独立窗口」两个按钮及 `ql:popout` IPC → 无独立窗口无例外。
6. **不处理**用户在嵌入窗口里手动操作与 agent 打架的情况（ego 协议自带 user_control，agent 侧自行感知）。
7. **清理**历史遗留的用户空间（"GitHub - ego" 隐藏窗口）。

## 已知边界（接受）

- cli-desk 退出时 `closeall` 杀掉所有已认领 ego 窗口（含 agent 的）；与"用 ego 时 cli-desk 一定在跑"的前提一致。
- 后台列表是渲染进程内存态：面板收起/应用重启后自然清空（窗口已不存在）。
- watcher 会认领任何冒出来的未管理 ego 顶层窗口（清理后基本只可能是 agent 的）。

## 实施中发现并修复的问题

1. **一个空间可能开两个窗口**：create 后立刻 goto（窗口还没被认领）时，ego 会多开一个可见窗口；窗口已认领后再 goto 则不会。两个窗口尺寸相同、都在渲染页面。
   修复：watcher 认领事件带 `visible`；渲染进程**认领即隐藏**（不让任何认领窗口浮在应用上，点标签才显示+贴面板）；同标题只留一个标签，后到的可见窗口把标签迁过去（标签始终指向活窗口）。
2. **ego 异常重启的垃圾窗口**（"新标签页 - ego"、"要恢复页面吗？"气泡）也会被认领成标签。修复：watcher 跳过默认标题（`新标签页` / `要恢复页面吗`）。
3. 调试教训：手动起 `ego-helper.ps1` 是**另一个进程**，`managed` 表为空——`show`/`anchor` 之类需要 managed 的命令在手动进程里是空操作；`close`/`findfree` 不依赖 managed，有效。验证窗口状态要用独立枚举脚本（04-temp/win-enum.ps1、all-ego-wins.ps1、child-enum.ps1）或截屏。

## 改动文件

- `src/ego-helper.ps1`：`pending` 集合、`FindAll()`（不滤隐藏）、`findfree` 命令、open/attach/closeall 挂钩。
- `src/main.js`：watcher 定时器；删 `ql:popout`。
- `src/renderer/quicklook.js`：`ql.bg` 状态、adopted/gone 事件、× 进后台、淘汰顺序、角标+浮层（变体 C）、删两按钮。
- `src/renderer/icons.js`：`bot` 图标。
- `src/renderer/style.css`：agent 标签、角标、浮层样式；`.pv-tabbar` 加 `position:relative`。
- `src/preload.js`：删 `qlPopout`。