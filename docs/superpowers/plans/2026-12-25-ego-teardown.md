# ego 拆除 + 桥技能替换 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 拆除 cli-desk 的 ego 依赖（启动/认领/原生窗口标签/设置选项/ego-helper.ps1），网页能力全部收敛到速览窗内嵌 view + 接管桥，并用新的 ql-bridge 技能替换 ego-browser 技能。

**Architecture:** 纯删除为主 + 两处小加固（linkTarget 迁移、view-open 白名单）。main.js 一次性去净 ego（核心 + watcher 链——watcher 依赖 egoHelper/EGO_DIRS，必须同任务删，否则中间态 ReferenceError）→ 删 ego-helper.ps1 与 preload 原生通道 → 渲染进程 quicklook.js 摘除原生标签路径（view 路径零改动）→ 设置/文件预览去 ego 选项 → 新技能替换。每个任务后 `node --test tests/` 保持全绿；渲染进程无单测，靠 grep 审计 + smoke + 用户重启后手动验收。

**Spec:** `docs/superpowers/specs/2026-12-25-quicklook-embedded-browser-design.md` §9（ego 拆除）；范围衔接见 `docs/superpowers/plans/2026-12-25-quicklook-takeover-bridge.md`「计划③衔接」节与 `docs/superpowers/plans/2026-12-25-quicklook-embedded-view-layer.md`「遗留事项」节。

## Global Constraints

- Electron 45.3.0，CommonJS；**零新增 npm 依赖**。
- 产物全 E 盘。
- 测试 `node --test tests/`：现 105 全绿，**只减不改增**（本计划不新增单测——删除与 main/preload/renderer 接线无测试承载面，见 Review Focus 与 Task 1 的 Ruling 说明）；smoke `npx electron scripts/<name>.js` 须 PASS 且 exit 0（ql-view/ql-snapshot/ql-ops/ql-ctl/ql-task）。
- 每任务一个 commit，commit 后直接推 origin/main（项目约定，不逐次问）。
- 渲染层保持纯 HTML/CSS/JS。
- **保留**（spec §9）：`tests/fixtures/ego-snapshot/` 语料 + `tests/ql-snapshot.test.js`（快照格式化器的验收语料）+ `scripts/ql-snapshot-smoke.js` 的 ego diff 说明注释；ego-lite 二进制不动。
- **view 标签路径零改动**：quicklook.js 的原生摘除不得触碰 view（WebContentsView）标签的任何行为——该路径是用户验收过的生产功能。
- 重启 cli-desk 一律走 `05-scripts\cli-desk-restart-detached.ps1`，且只由用户触发（重启会杀会话宿主终端）；计划执行期间不重启应用。
- 删除文件用 `git rm`；不留 .bak。

## Review Focus

1. 渲染进程原生引用残留：quicklook.js 摘除 isNative/hwnd 路径后，grep `isNative|qlShow|qlClose|qlNav|qlAnchor|adopted|helper-exit|\.hwnd` 在 src/ 下应零命中（fixtures/文档注释除外）——残留会在 view 标签路径上炸出 undefined 调用。
2. 旧配置兼容：用户 config.json 里 `linkTarget: 'ego'` 必须一次性迁移到 'quicklook'（链接打开不崩、不静默丢）。
3. 退出路径干净：删 egoHelper 后 app quit / selftest 退出不得引用已删对象（ReferenceError 会让退出挂起）。
4. ql:view-open 白名单：仅 http/https 放行；file://、javascript:、about: 等拒绝（防御深度）。已核实不误杀：QL_HOME=https 起始页 ✓；smoke 直接 createQlViews 不走该 IPC ✓；本地文件预览走独立 qlOpenFile 通道（file 标签）不受影响 ✓。
5. files.js 链接点击与 app.js 设置面板：quicklook/system 两目标行为不变，ego 选项消失不留死分支。

## 范围外（明确 defer，不在本计划）

- 隐藏 view 内存策略（throttle/销毁重评）——计划①遗留，独立议题。
- back/forward 按钮 disabled 态——UI 打磨，非 ego 相关。
- 拖宽错位诊断埋点（[bounds] 系列）——等用户彻底确认不再现后单独删。

---

### Task 1: main.js ego 全拆 + 两处加固

**Files:**
- Modify: `src/main.js`

**Interfaces:**
- Consumes: 无（首任务）
- Produces: `ql:view-open` 仅收 http/https URL；config.linkTarget 取值收敛为 'quicklook' | 'system'；`link:openInEgo`、`ql:anchor`/`ql:show`/`ql:nav`/`ql:close` IPC 消失；`ql:event` 不再发 `adopted`/`helper-exit`（渲染进程处理器 Task 3 同步摘除；事件源消失后渲染进程分支变不可达死代码，安全）

**顺序约束**：watcher/认领链依赖 egoHelper/EGO_DIRS/cleanTitle/hostHwnd——必须与 ego 核心**同任务删净**，否则 watcher setInterval 每 1.5s 对已删对象抛 ReferenceError（被 catch 吞掉不崩，但是脏中间态）。

拆除点（行号为 2026-12-25 HEAD 参考，以内容锚定为准）：
1. L42 config 默认值注释去 ego 字样。
2. **新增迁移**（加固①）：config 载入后 `if (config.linkTarget === 'ego') config.linkTarget = 'quicklook';`（一次性归一，saveConfig 落盘）。L51 旧迁移 `openLinksInEgo === false → system` 保留（服务更早时代的配置，与本迁移不冲突）。
3. L886-902 `openUrl`：删 'ego' 分支与 `ipcMain.handle('link:openInEgo', ...)`。
4. L904-963 ego 区段：`EGO_DIRS`、目录扫描函数、`egoHelper` 对象（spawn ego-helper.ps1、call、**helper-exit 事件发送 L949**）整体删除。
5. L965-966 `cleanTitle`/`hostHwnd`：grep 确认仅 watcher/ego 使用后删除（已核实：cleanTitle 仅 L1262、hostHwnd 仅 L1265，均 watcher 内 → 删）。
6. L980-984：`ql:anchor`/`ql:show`/`ql:nav`/`ql:close` 四个 ipcMain 处理器 + `app.on('will-quit')` 的 egoHelper.kill。
7. L1211-1276「agent 窗口自动认领」整段：注释块、`egoBrowserExe`、`spaceSnap`、`agentSpaceNames`、`qlAdopting`、`setInterval` watcher（findfree/attach/adopted 发送）。
8. L1368/1375-1379：win close 流程里 egoReleased/egoHelper closeall 段（保留 win.close() 主路径）；L1433/1434-1449 selftest `WIN:geom`/`WIN:lag` 分支；L1483 selftest 退出 `egoHelper.call('closeall')` 行。WIN:move/size/min/restore 保留。
9. **新增白名单**（加固②）：`ql:view-open` handler 入口校验 `url` 以 `http://`/`https://` 开头（大小写不敏感），否则直接 return 不建 view。

**Ruling（无单测承载）**：迁移与白名单都是 main.js 内联逻辑，仓库测试只载纯逻辑模块（ql-control/ql-snapshot/ql-ops/ql-bridge-cmds），main.js 不进 node:test——两处加固靠 Review Focus #2/#4 的核实 + 收尾手动验收兜底。不为单行归一/校验提取纯模块（过度工程）。

- [ ] **Step 1: 拆除与加固**（按上述 9 点；每删一段 grep 确认无残留引用）
- [ ] **Step 2: 验证** — `node --check src/main.js`；`node --test tests/` → 105 pass；`npx electron scripts/ql-ctl-smoke.js` → PASS；grep `adopted|helper-exit|findfree|listTaskSpaces|EGO_DIRS|egoHelper` src/main.js 零命中
- [ ] **Step 3: Commit** — `git add src/main.js && git commit -m "refactor(速览): main 拆除 ego 全部依赖（核心/watcher/原生通道/quit 清理）+ linkTarget 迁移 + view-open 白名单"` && push

---

### Task 2: 删 ego-helper.ps1 + preload 原生通道

**Files:**
- Delete: `src/ego-helper.ps1`（`git rm`）
- Modify: `src/preload.js`

**Interfaces:**
- Consumes: Task 1 已删 main 侧处理器（ql:anchor/show/nav/close、link:openInEgo、ql:openWeb 本无 handler）
- Produces: preload 不再暴露 `qlAnchor`/`qlShow`/`qlNav`/`qlClose`/`openInEgo`/`qlOpenWeb`（渲染进程调用点 Task 3 删——Task 1 后原生标签已不可创建（无 watcher/adopted），渲染进程残留调用不可达，安全）

1. `git rm src/ego-helper.ps1`。
2. preload.js 删：L20 `qlOpenWeb`（死代码：main 无 'ql:openWeb' handler，渲染进程用自有 qlOpenWeb 函数——计划①遗留确认）、L21-24 `qlAnchor`/`qlShow`/`qlNav`/`qlClose`、L36 `openInEgo`。

- [ ] **Step 1: 删除**
- [ ] **Step 2: 验证** — `node --check src/preload.js`；`node --test tests/` → 105 pass；`ls src/ego-helper.ps1` 不存在；grep `ego-helper|openInEgo|qlAnchor` src/main.js src/preload.js 零命中（渲染进程命中留给 Task 3）
- [ ] **Step 3: Commit** — `refactor(速览): 删 ego-helper.ps1 与 preload 原生 ego 通道` && push

---

### Task 3: quicklook.js 原生标签路径摘除（本计划最大手术）

**Files:**
- Modify: `src/renderer/quicklook.js`

**Interfaces:**
- Consumes: Task 2 已删 preload 通道
- Produces: 速览窗网页标签只有 view 形态（`kind:'web' && view:true`）；`ql.items` 不再有 hwnd 形态

摘除规则（**view 路径零改动**——只删原生分支，不动 view 行为）：
1. `isNative`（L21）及全部调用点：L47/51/77/99/128（close/show 分支）、L273（panel onClose）、L292-300（工具栏 nav/显示）、L308-312（`qlShowNative`/`qlPlace` anchor）、L460（ctx 菜单 isNative agent 分支）、L536（panel.onClosed）、L542/546/554（bg 覆盖显隐）、L623（标题更新）、L635-637（dedup）、L648、L661-662（helper-exit 处理）、L678（covered 显隐）。
2. `ql:event` 处理器里 `adopted`（加原生标签）与 `helper-exit`（助手退出提示）分支整体删除；`view-gone`/`view-loaded` 等 view 事件**保留**。
3. `bgKey(b)`：原生 'h:'+hwnd 形态消失后收敛为 tabId 键（保留函数、简化分支）。
4. `qlCloseItem`/`qlToBackground`：原生窗口分支删除，只留 view 收起/销毁路径（`qlToBackgroundView` 保留）。
5. pv-miss 死分支清理（计划①遗留「渲染端 pv-miss 死分支」——ego 时代的未命中面板；view 全覆盖后不可达，grep `pv-miss` 定夺删除范围）。
6. `qlIcon`/`qlTitle`/agent 样式：view 标签的 agent 逻辑**不动**（接管/归还/确认条验收过的行为）。

- [ ] **Step 1: 摘除**（先 grep `isNative|\.hwnd|qlShow|qlClose|qlNav|qlAnchor|adopted|helper-exit|pv-miss` 列全清单再动手）
- [ ] **Step 2: 验证** — `node --check src/renderer/quicklook.js`；Review Focus #1 的 grep 审计在 src/renderer/ 下零命中；`node --test tests/` → 105 pass；`npx electron scripts/ql-view-smoke.js` 与 `scripts/ql-ctl-smoke.js` → PASS（view 路径回归）
- [ ] **Step 3: Commit** — `refactor(速览): 摘除原生 ego 窗口标签路径，网页标签收敛为内嵌 view` && push

---

### Task 4: 设置/文件预览去 ego 选项

**Files:**
- Modify: `src/renderer/app.js`
- Modify: `src/renderer/files.js`

**Interfaces:**
- Consumes: Task 1 迁移保证旧 'ego' 配置不再出现
- Produces: linkTarget 设置只剩「右侧速览窗 / 系统浏览器」

1. app.js L1118 segmented 选项删 `['ego', 'ego 独立窗口']`。
2. files.js L245-264：`linkTarget()` 的 'ego' 分支、L252 `api.openInEgo` 调用、L253 toast 的 ego 文案、L264 底部提示的 ego 项——全删；quicklook/system 两分支行为不动。

- [ ] **Step 1: 删除**
- [ ] **Step 2: 验证** — `node --check` 两文件；`node --test tests/` → 105 pass；grep `'ego'|"ego"` src/renderer/ 零命中（quicklook.js 注释里的历史说明可留）
- [ ] **Step 3: Commit** — `refactor(速览): 设置与文件预览去 ego 链接选项` && push

---

### Task 5: 技能替换——ql-bridge 替换 ego-browser

**Files:**
- Create: `E:\ClaudeData\skills\ql-bridge\SKILL.md`
- Delete: `E:\ClaudeData\skills\ego-browser\`（整个目录；用户级技能目录非 git 管辖，直接删；删前 `ls` 盘点，有独有价值的内容（如快照语料指引）迁入新技能或直接丢弃，ledger 记录）

**Interfaces:**
- Consumes: 桥命令面（`scripts/ql-bridge-cli.js` + `src/ql-bridge-cmds.js`，计划②交付，已验收）
- Produces: 新技能供 agent 做网页任务时使用；ego-browser 技能消失

SKILL.md 内容大纲（frontmatter name/description 照现有技能格式）：
1. **何时用**：任何浏览器任务（打开网页、搜索、读页面、操作页面）——要求 cli-desk 在跑（常驻）。
2. **CLI 形态**：`node E:\Workstation\01-apps\CLI-desk\scripts\ql-bridge-cli.js <cmd.dot.path> [--key value]...`；termId 自动；成功=紧凑 JSON stdout exit 0，失败=stderr exit 1，用法错 exit 2；超时 30s。
3. **命令表**：ping / task.create --name / task.finish / task.status [--task] / tab.open --url --task / tab.close / tab.list / snapshot --task --page / click --target / type --target --text / navigate --url / wheel / js --code / cdp（**写技能前读 ql-bridge-cmds.js 分发 case 列表逐条核对参数名**）。
4. **target 定位器**：`role:button[name="…"]` / `css:…` / `href:…` / 纯数字 ref（snapshot 输出里的 ref=N；导航即作废 refMap，重拍再点）。
5. **控制语义**：agent 页有遮罩=agent 控制中；用户接管后命令被拒「用户正在操作」——**轮询约定**：被拒后轮询 `task.status` 发现归还（state 回 ready 且 ownership 回 agent）再重拍快照继续；停止任务=彻底取消（UI 有确认条），被拒「任务已结束/已关闭」则重建任务重开页。
6. **快照**：ego 兼容 AX 树语法（snapshot 输出即语法规格；格式细节 `src/ql-snapshot.js` 头注释）。
7. **长任务模式**：后台脚本逐步执行 + 遇拒判定（拒绝只有三种：用户正在操作/任务已结束/任务已关闭——暂停语义已撤回）。

- [ ] **Step 1: 核对命令面**（读 ql-bridge-cmds.js 分发 case，命令表与参数名逐条对齐）
- [ ] **Step 2: 写新技能** `E:\ClaudeData\skills\ql-bridge\SKILL.md`
- [ ] **Step 3: 删 ego-browser 技能目录**（删前盘点；有价值内容先迁）
- [ ] **Step 4: 验证** — 列目录核对 ql-bridge 存在、ego-browser 消失；新会话技能列表确认（用户侧或 /help）；`node --test tests/` → 105 pass
- [ ] **Step 5: 无 commit**（技能目录在 E:\ClaudeData 非 git 仓库——ledger 记录产物路径）

---

## 收尾（计划级）

- 全量验证：`node --test tests/` 105 pass + 全部 smoke（ql-view/ql-snapshot/ql-ops/ql-ctl/ql-task）PASS + Review Focus #1 的全局 grep 审计（src/ 下 ego 符号零命中，fixtures/文档注释除外）。
- 用户重启 cli-desk 后手动验收清单：
  1. 链接点击（files 预览/终端链接）→ 速览窗 view 标签正常打开，无 ego 窗口冒出
  2. 设置面板链接方式只剩两项；旧配置 linkTarget='ego' 的用户链接仍走速览窗
  3. 速览窗：开页/收起/后台列表/接管/归还/确认条停止——与验收时行为一致（view 路径回归）
  4. 任务中 snapshot/click/type/navigate 正常（桥回归）
  5. 应用退出干净（无 ego 残留进程、无报错）
- ledger 收集全部 Ruling 与 deferred 进最终报告。