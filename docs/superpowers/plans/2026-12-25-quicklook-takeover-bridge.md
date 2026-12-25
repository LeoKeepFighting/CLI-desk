# 速览窗接管桥（计划②）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 agent 通过命名管道桥感知与操作 cli-desk 内嵌网页（快照语法与 ego 全同、操作走 CDP、控制语义镜像 ego 状态机），用户可围观（零遮挡遮罩）并经底部条接管/归还/停止任务。

**Architecture:** 主进程起 HTTP-over-named-pipe 桥服务器（复用 clash-api 的管道帧模式，方向反转为服务端）；纯逻辑模块（任务注册表+控制状态机、快照格式化器、loc 解析器）node:test 全覆盖；CDP 操作与遮罩/底部条经 webContents.debugger 与 sandboxed preload 注入页面；渲染进程只加 agent 标签展示（任务名/后台列表），保持纯 HTML/CSS/JS。

**Spec:** `docs/superpowers/specs/2026-12-25-quicklook-embedded-browser-design.md` §2–§7（§8 已随计划①交付；§9 ego 拆除属计划③）。快照规则全集：`E:\Workstation\docs\knowledge\rea-ledger.md`「2026-12-24 行为差分」节；ego 输出样本：`E:\Workstation\99-temp\ego-snapshot-samples\`（99-temp 会被自动清理，Task 3 第一步先拷入 tests/fixtures）。

## Global Constraints

- Electron 45.3.0，CommonJS；**零新增 npm 依赖**（只用 node 内置 net/fs/path/http/child_process）。
- 产物全 E 盘。
- 测试命令 `node --test tests/`：现 44 个全绿，只增不改；smoke 脚本 `npx electron scripts/<name>.js` 须打印 PASS 且 exit 0。
- 每任务一个 commit，commit 后直接推 origin/main（项目约定，不逐次问）。
- 渲染层保持纯 HTML/CSS/JS，不加深 Electron 专属耦合（将来 Tauri/WebView2 一对一映射）。
- 快照语法与 ego 逐字节对齐为验收基线；开发期 ego 二进制保留作 diff 基准；**watcher/认领链（main.js ~1034 起）本计划不动**（计划③拆）。
- 遮罩零 tint、不遮挡页面内容；底部条两种模式始终可点；agent 模式 view 不抢终端键盘焦点；接管时焦点进页面、归还时回终端。
- 内存策略（spec §6 写死）：隐藏 view 在任务存活期间不销毁；仅在关标签（彻底关闭）/ finish / 应用退出时销毁。

## Review Focus

1. user 模式下 agent 的一切操作指令被明确拒绝（"用户正在操作"），且零副作用——Task 2 `agentCommand` 门控测试。
2. agent 对用户页首次操作自动翻 ownership=agent（遮罩+底部条随之出现），用户经「接管」可拿回——Task 2 翻转测试 + Task 6 smoke。
3. 快照输出与 ego 语法对齐：头部/缩进/token/text 叶/ref 计数/loc=/url=/iframe 内联/隐藏过滤——Task 3 规则单测 + example.com golden 对照 + 开发期 ego diff。
4. 页面导航后旧 `ref=N` 失效：refMap 必须作废并给明确错误，不得误操作旧元素——Task 4 失效测试。
5. agent 模式键盘归终端（view 不被聚焦/焦点不被抢）；接管/归还的焦点切换正确——Task 5 焦点探测步骤 + Task 6 手动验收。

---

### Task 1: 桥管道服务器 + CLI 骨架 + TERM_ID 注入

**Files:**
- Create: `src/ql-bridge.js`
- Create: `scripts/ql-bridge-cli.js`
- Test: `tests/ql-bridge.test.js`
- Modify: `src/main.js`（pty spawn env 注入；桥启动挂接）

**Interfaces:**
- Consumes: 无（首任务）。管道帧模式参照 `src/clash-api.js`（客户端侧；本任务反转为服务端）。
- Produces:
  - `createQlBridgeServer({ pipeName, handler, log })` → `{ start(), stop() }`。`handler(req, respond)`：req=`{cmd:string, args:object, termId?:string}`（cmd 为点分名如 `task.create`），respond 收 `{ok:true,data}` 或 `{ok:false,error:string}`，二者皆可为 Promise。
  - 协议：HTTP/1.1 over `\\.\pipe\<pipeName>`，一连接一请求，`POST /api/<cmd>`，JSON body；响应 `{"ok":…}` JSON，`Connection: close`。管道名固定 `cli-desk-ql-bridge`；绑定失败（实例残留占用）→ log 警告并禁用本实例桥，不崩。
  - CLI 调用形态：`node scripts/ql-bridge-cli.js <cmd.dot.path> [--key value]...`；`--key value` 聚合成 args（值以 `{`/`[` 开头或为数字/true/false 时 JSON.parse，否则字符串；同键重复→数组）；自动附带 `termId: process.env.CLI_DESK_TERM_ID`；管道名可用 `QL_BRIDGE_PIPE` 环境变量覆盖（测试/smoke 用）。成功：stdout 打印 data 的 JSON、exit 0；失败：stderr 打印 error、exit 1；找不到管道：stderr `桥不可用（cli-desk 在跑吗?）`、exit 1。
  - 本任务命令面只有 `ping` → `{pong:true, termId: req.termId||null}`。
  - main.js：pty spawn（~257 行 `env: childEnv()` 处）改为 `env: {...childEnv(), CLI_DESK_TERM_ID: termId}`（termId 来自 `pty:new` handler 入参；必须在 childEnv 的 SESSION_MARKER_VARS 清洗之后加）。桥启动：`ensureQlBridge()` 仿 `ensureQlViews()`（main.js ~999），app ready 时创建，handler 本任务只接 ping，deps 注入口留 `{ getQlViews, terms, emitQlEvent }`（后续任务消费）。

- [ ] **Step 1: 写失败测试 `tests/ql-bridge.test.js`**（pipeName 用 `cli-desk-ql-bridge-test-<pid>` 防串扰；每个测试自建 server/stop 清理）：
  - `'ping 往返：POST /api/ping → {ok:true,data:{pong:true}}'`——net.connect 手写 HTTP 帧（照 clash-api.js 客户端写法），断言响应 JSON。
  - `'未知 cmd → {ok:false,error}'`——POST /api/nope → ok:false。
  - `'termId 透传：handler 收到 args 与 termId'`——handler 桩记录入参断言。
  - `'请求中途断开连接：服务器不崩，后续 ping 仍正常'`——socket 写完请求头即 destroy，再发正常 ping。
  - `'CLI: 对测试服务器 ping → stdout JSON、exit 0'`——child_process 起 CLI，env 设 QL_BRIDGE_PIPE，断言 stdout 含 `"pong":true`、exitCode 0。
  - `'CLI: 服务器不在 → exit 1 且 stderr 非空'`——QL_BRIDGE_PIPE 指不存在名字。
- [ ] **Step 2: 跑测试确认失败** — `node --test tests/ql-bridge.test.js`，Expected: FAIL（Cannot find module '../src/ql-bridge.js'）。
- [ ] **Step 3: 实现 `src/ql-bridge.js` + `scripts/ql-bridge-cli.js`** — 服务器：net.createServer(pipePath)、HTTP 帧解析（复用 clash-api 的 \r\n\r\n 分帧思路，body 按 Content-Length）、一请求一响应一断连、handler 异常 catch 成 `{ok:false,error}`。CLI：argv 解析→帧→响应打印，逻辑全部落在上述 Produces 的语义里。
- [ ] **Step 4: 跑测试确认通过** — `node --test tests/`，Expected: 50/50（44+6）。
- [ ] **Step 5: main.js 接线** — TERM_ID env 注入（上面 Produces 的改法）+ `ensureQlBridge()`（handler 只回 ping；deps 占位）。`node --check src/main.js`。手动验证：重启 cli-desk 后在任一终端跑 `node E:\Workstation\01-apps\CLI-desk\scripts\ql-bridge-cli.js ping` → 输出含非空 termId；在外部 PowerShell 跑 → termId 为 null。
- [ ] **Step 6: Commit + 推送** — `git add src/ql-bridge.js scripts/ql-bridge-cli.js tests/ql-bridge.test.js src/main.js && git commit -m "feat(桥①): 命名管道服务器+CLI 骨架+TERM_ID 注入"` 后推 origin/main。

---

### Task 2: 任务注册表 + 控制状态机（纯逻辑）

**Files:**
- Create: `src/ql-control.js`
- Test: `tests/ql-control.test.js`

**Interfaces:**
- Consumes: 无（纯逻辑，不 require electron）。
- Produces: `createQlControl()` → 对象，全部方法**纯状态变更，副作用以返回值（effect 描述）表达**，由调用方（main）执行：
  - `createTask(name, termId)` → `{taskId}`；task=`{id, name, termId, state:'ready', pages:[]}`；state ∈ `ready|user_control|finished|closed`。
  - `attachPage(taskId, tabId, origin)` → `{ok}`；page=`{tabId, label:'p<N>'（任务内顺序，p1 起）, origin:'user'|'agent', ownership:'agent'|'user'}`；origin='agent' 初始 ownership='agent'。
  - `linkUserPage(tabId, taskId)` → `{ok|error}`；用户页被 agent 首次触碰时挂进任务（origin='user'，ownership 翻 'agent'，返回 `{flip:true}` effect 数据）。
  - `agentGate(tabId)` → `{ok:true,page,task}` 或 `{ok:false,error}`；error 文案定格：ownership='user'→`'用户正在操作'`；task.state='finished'→`'任务已结束'`；task.state='closed'/无任务→`'任务已关闭'`。**agentGate 通过是唯一放行路径，所有 agent 命令先过它。**
  - `agentTouch(tabId)` → `{flip:boolean}`；用户页首次 agent 操作：ownership user→agent（flip=true，调用方据此推遮罩/条）。
  - `takeOver(tabId)` → `{ok}`；用户接管：ownership→'user'，task.state→'user_control'。
  - `handBack(tabId)` → `{ok}`；归还：ownership→'agent'，task.state→'ready'。
  - `ctlStatus(tabId)` → `{ownership, state, taskName, pages:[{tabId,label,origin,ownership}], url?}`（url 可选注入）。
  - `finishTask(taskId, keep)` → `{effects:[...]}`；keep=tabId 数组。effect 种类（调用方执行）：`{kind:'closeView', tabId}`（origin='agent' 且不在 keep）、`{kind:'releasePage', tabId}`（ownership→'user'：origin='user' 的页全部保留释放；keep 列出的 agent 页保留转用户页）、task.state→'finished'。
  - `viewGone(tabId)` → `{}`；view 在 finish 之外销毁：含该页的 task.state→'closed'（镜像 ego closed）。
  - `closeTaskPage(taskId, tabId)` → `{effects}`；用户彻底关闭某页：从 pages 移除，产生 `{kind:'releasePage'…}` 视 ownership 而定；任务 pages 空 → state='finished'。
  - `findByTerm(termId)` → `taskId|null`；`taskByName(name)` → `task|null`。
- [ ] **Step 1: 写失败测试 `tests/ql-control.test.js`**（每条一个 test，断言返回值与状态字段）：
  - `'createTask → ready + termId 绑定（findByTerm 命中）'`
  - `'attachPage → label p1/p2 顺序、agent 页初始 ownership=agent'`
  - `'agentGate：agent 页放行 {ok:true}'`
  - `'agentGate：user 页拒绝，error="用户正在操作"'`
  - `'agentGate：finished 任务拒绝 "任务已结束"；closed 任务拒绝 "任务已关闭"'`
  - `'agentTouch：用户页 ownership 翻 agent，flip=true；再触 flip=false'`
  - `'takeOver/handBack：ownership 与 task.state 双向迁移（user_control↔ready）'`
  - `'finishTask：origin=user 页保留释放；origin=agent 页产生 closeView；keep 内 agent 页转 releasePage；state=finished'`
  - `'viewGone：含页任务 → closed'`
  - `'closeTaskPage：pages 空 → finished；非空 → 任务续存'`
- [ ] **Step 2: 跑测试确认失败** — `node --test tests/ql-control.test.js`，Expected: FAIL（Cannot find module）。
- [ ] **Step 3: 实现 `src/ql-control.js`** — 内部 `Map taskId→task` + `Map tabId→{taskId,page}`；按上述签名与定格文案实现，无 I/O。
- [ ] **Step 4: 跑测试确认通过** — `node --test tests/`，Expected: 60/60（50+10）。
- [ ] **Step 5: Commit + 推送** — `git add src/ql-control.js tests/ql-control.test.js && git commit -m "feat(桥②): 任务注册表+控制状态机（纯逻辑，effect 外置）"`。

---

### Task 3: 快照格式化器 + CDP 会话管理

**Files:**
- Create: `src/ql-cdp.js`（per-tab debugger 会话管理，Task 4 复用）
- Create: `src/ql-snapshot.js`（纯格式化器 + refMap 状态）
- Create: `tests/ql-snapshot.test.js`
- Create: `tests/fixtures/ego-snapshot/`（第一步从 99-temp 拷入）
- Create: `scripts/ql-snapshot-smoke.js`

**Interfaces:**
- Consumes: Task 1 的管道（本任务不接命令，只备模块）；`webContents.debugger`（Electron 45 内置）。
- Produces:
  - `src/ql-cdp.js`：`createQlCdp({ getWebContents })` → `{ send(tabId, method, params?), attach(tabId), detach(tabId), isAttached(tabId) }`；attach 用默认会话（一 webContents 一个 debugger），send 包 `debugger.sendCommand` 的 Promise 化与错误串。
  - `src/ql-snapshot.js`：
    - `formatSnapshot({ label, title, nodes, refBase, scope, root, includeStableLocator })` → `{ text, refs, nextRefBase }`。nodes=归一化节点数组 `[{nodeId, role, name, value, ignored, childIds, parent?}]`（由 fetchAXTree 从 getFullAXTree 原始结果归一化）；refs=`Map<number,{nodeId,role,name}>`（供 click/type/subtree-root 解析）；纯函数（refBase 显式传入，状态在外）。
    - `normalizeAxTree(rawNodes)` → 上述 nodes 数组（getFullAXTree 的 `{nodes:[{nodeId, ignored, role:{value}, name:{value}, value:{value}, childIds, parentId}]}` → 拍平带 parent 引用）。
    - `createQlSnapshot({ getWebContents, cdp })` → `{ snapshot(tabId, opts), refMap(tabId), invalidate(tabId), refBase(tabId) }`；snapshot 经 cdp 拉 AX 树→normalize→format（label/refBase 按 tabId 维护，**跨导航持续**：invalidate 只清 refs 映射不清 refBase 计数——镜像 ego"同页多次快照/跳转递增"）；opts=`{scope:'full_page'(默认)|'subtree', root, includeStableLocator:true(默认)}`；scope=viewport 一期不做（决策：全树即超集，agent 自行过滤——记入 ledger 型注释）。
  - **格式化规则常量**（逐条来自 rea-ledger 行为差分，执行时照抄语义）：
    - 头部 `[<label> "<title>"]`（API 层拼，title=document.title）；root 行 0 空格，每深一层 +2 空格。
    - 行格式 `<indent><token>[ "<text>"][ [注解]]`；注解 `", "` 连接、外包 `[` `]`；text 叶 = `text "…"`（多语/引号原样，不截断）。
    - role→token 映射表（初版，执行时以 fixtures/ego 语料 diff 校正；未命中且非忽略的可见节点**不产行、只递归子节点**（generic 容器不进树，与样本一致））：RootWebArea→root、Iframe→iframe、link→anchor、button→button、StaticText→text、heading→heading、paragraph→paragraph、image→image、Canvas→canvas、video→video、form→form、textbox→textbox、checkbox→checkbox、radio→radio、combobox→combobox、listbox→listbox、searchbox→searchbox、spinbutton→spinbutton、output→output、input_hidden 类（hidden input 已被 AX 忽略，正常不出现）→input_hidden、table→table、row→table_row、cell/columnheader/rowheader→table_cell、list→unordered_list（有序/无序区分一期不做，低优先）、listitem→list_item、dialog→dialog_modal（modal 区分一期不做）、SVGRoot→svg_root、math→math、group→group。
    - `ref=N`：仅交互节点（button/textbox/combobox/anchor/iframe/radio/checkbox/spinbutton/searchbox/listbox）带；每页顺序计数器，跨快照/导航递增（refBase）。
    - `loc=`（includeStableLocator 默认 true）：button→`role:button[name="<可访问名>"]`；textbox/checkbox/radio/combobox 等表单控件→`css:<tag>[name="<name>"]`（tag 一期统一按控件类型推定：textbox→input、checkbox→input、combobox→select——diff 校正）；anchor→`href:<url>`。长名不过滤（低优先未知，决策：照发）。
    - `url=`：anchor 带 href、iframe 带 src（节点 value/name 里取不到时省略该注解）。
    - iframe：full_page 时内容内联为嵌套 root 子树（iframe 行 → root → 内容）；subtree root 指向 iframe ref 时同此。
    - 过滤：ignored 节点不进树；空 textbox 无 text 子行；placeholder 成为 text 子行（AX name 即 placeholder 时按 ego 样本处理——diff 校正）。
    - subtree：root=`@<ref>` 或 locator 串；root 非快照 ref → 抛错文案照抄 ledger（`subtree scope requires root to be a snapshot ref…`）。
    - 四个低优先未知按上述决策落地（不截断/不过滤 loc/ignore includeActionMarks/generic 不进树），代码注释标注"低优先未知，决策见计划 Task 3"。
- [ ] **Step 1: 拷贝语料** — `mkdir -p tests/fixtures/ego-snapshot && cp /e/Workstation/99-temp/ego-snapshot-samples/* tests/fixtures/ego-snapshot/`（99-temp 自动清理，先保命）。
- [ ] **Step 2: 写失败测试 `tests/ql-snapshot.test.js`**（手工构造 nodes 数组喂 formatSnapshot）：
  - `'头部行 [p1 "标题"] 与 root 零缩进、子层 +2 空格'`
  - `'token 映射表逐角色（表驱动：每角色一个最小树，断言 token 行）'`
  - `'text 叶：多语/含引号原样、不截断（>200 字符照发）'`
  - `'ref 仅交互节点、顺序计数、refBase 续接递增'`
  - `'loc= 三形态：button role:、表单控件 css:、anchor href:'`
  - `'url= 注解：anchor href / iframe src'`
  - `'iframe 内联嵌套 root 子树（full_page）'`
  - `'ignored 节点不进树；空 textbox 无 text 子行'`
  - `'subtree scope：root=@ref 输出该子树+头部；非法 root 抛定格文案'`
  - `'golden：按 fixtures 中对应 example.com 的那份 round 语料（核对内容后选定）构造其 AX 树 fixture，输出与语料逐字节对齐（ego 未知行为差异须在测试注释里逐条列明）'`
  - `'normalizeAxTree：getFullAXTree 原始形状 → 拍平 nodes（parent/childIds 关系保持）'`
  - `'createQlSnapshot 状态：invalidate 清 refs 但保留 refBase 计数（导航后新快照 ref 续接递增）'`
- [ ] **Step 3: 跑测试确认失败** — `node --test tests/ql-snapshot.test.js`，Expected: FAIL（Cannot find module）。
- [ ] **Step 4: 实现 `src/ql-cdp.js` + `src/ql-snapshot.js`** — cdp 管理器照 Produces 签名；格式化器按规则常量实现（映射表导出为 `ROLE_TOKEN_MAP` 供测试表驱动复用）。
- [ ] **Step 5: 跑测试确认通过** — `node --test tests/`，Expected: 72/72（60+12）。
- [ ] **Step 6: smoke `scripts/ql-snapshot-smoke.js`** — 隐藏 BrowserWindow + createQlViews + cdp/snapshot：load `https://example.com` → snapshot → 断言 text 以 `[p1 "Example Domain"]` 开头、含 anchor/text token → 打印 `SNAPSHOT SMOKE PASS` exit 0。**开发期 diff 验收（手动步）**：同页跑 ego-browser `page.snapshot()`（full_page）对照输出，差异仅限已决策的四个低优先未知；结果记入 ledger。
- [ ] **Step 7: Commit + 推送** — `git add src/ql-cdp.js src/ql-snapshot.js tests/ql-snapshot.test.js tests/fixtures/ego-snapshot scripts/ql-snapshot-smoke.js && git commit -m "feat(桥③): 快照格式化器（ego 语法对齐）+ CDP 会话管理"`。

---

### Task 4: CDP 操作（click/type/navigate/wheel/js/直通）

**Files:**
- Create: `src/ql-ops.js`
- Create: `tests/ql-ops.test.js`（loc 解析纯函数部分）
- Create: `tests/fixtures/ops-page.html`（本地操作靶页：button+input+链接）
- Create: `scripts/ql-ops-smoke.js`

**Interfaces:**
- Consumes: Task 3 `createQlCdp` 的 `send/attach/detach`；Task 3 `createQlSnapshot` 的 `refMap(tabId)`（ref→节点映射）与 `invalidate(tabId)`。
- Produces: `createQlOps({ cdp, getRefs, invalidateRefs })` →
  - `parseLocator(s)` → `{kind:'role'|'css'|'href', role?, name?, selector?, url?}` 或 null（纯函数）。语法：`role:<role>[name="<name>"]`、`css:<selector>`、`href:<url>`。
  - `click(tabId, target)`：target=ref 数字或 locator 串。解析→元素中心坐标（Runtime.evaluate getBoundingClientRect）→ `Input.dispatchMouseEvent` mousePressed+mouseReleased（click 类型）。locator 解析：role→`document.querySelectorAll('[role=…]')` 按 name 过滤；css→querySelector；href→`a[href=…]`。
  - `type(tabId, target, text)`：解析→聚焦（Runtime.evaluate el.focus()）→ `Input.insertText`。
  - `wheel(tabId, {dx,dy})`：`Input.dispatchMouseEvent` mouseWheel。
  - `navigate(tabId, url)`：`Page.navigate`；http(s) 之外协议拒绝（`'只允许 http/https'`）。
  - `js(tabId, snippet)`：`Runtime.evaluate`（awaitPromise:true, returnByValue:true）→ `{result}`。
  - `cdp(tabId, method, params)`：直通 `cdp.send`（比 ego 原能力多，spec §5）。
  - 错误文案定格：ref 不在 refMap → `'引用已失效（页面已导航或元素不存在），请重新 snapshot'`；locator 无命中 → `'定位器无命中: <原文>'`；未 attach → `'view 不存在或已崩溃'`。
  - main 接线（本任务含）：ql-views 的 `view-nav` 事件 → 调 `invalidateRefs(tabId)`（导航即作废 refMap；refBase 计数不动，Task 3 语义）。
- [ ] **Step 1: 写失败测试 `tests/ql-ops.test.js`**：
  - `'parseLocator：role/css/href 三形态解析正确'`
  - `'parseLocator：非法串 → null'`（空串、`foo:bar`、缺 name 的 role: 等）
- [ ] **Step 2: 跑测试确认失败** — Expected: FAIL（Cannot find module）。
- [ ] **Step 3: 实现 `src/ql-ops.js`** — 按 Produces 签名；debugger attach 惰性（首次操作时 attach，detach 由 main 在 view close 时调）。
- [ ] **Step 4: 跑测试确认通过** — `node --test tests/`，Expected: 74/74（72+2）。
- [ ] **Step 5: smoke `scripts/ql-ops-smoke.js`** — 隐藏窗 + 本地 http server（node http 临时端口 serve tests/fixtures/）load `ops-page.html`：snapshot 建 refMap → `click` button ref → `js` 断言页面 onclick 写的标记变化 → `type` input → 断言 value → `navigate` → 断言 URL → 旧 ref 再 click → 断言抛'引用已失效'定格文案 → `cdp` Page.getFrameTree 直通断言 → 打印 `OPS SMOKE PASS` exit 0。
- [ ] **Step 6: main.js 接线** — ops 实例创建（deps: cdp/refMap/invalidate）+ view-nav→invalidateRefs。`node --check src/main.js`。
- [ ] **Step 7: Commit + 推送** — `git add src/ql-ops.js tests/ql-ops.test.js tests/fixtures/ops-page.html scripts/ql-ops-smoke.js src/main.js && git commit -m "feat(桥④): CDP 操作（click/type/wheel/navigate/js/直通）+ 导航失效 refMap"`。

---

### Task 5: 遮罩 + 底部控制条（preload 注入）

**Files:**
- Create: `src/ql-bridge-preload.js`
- Modify: `src/ql-views.js`（open() 给所有 view 挂桥 preload）
- Modify: `src/main.js`（ctl IPC：hello 应答/状态推送/按钮动作/焦点管理）
- Create: `scripts/ql-ctl-smoke.js`

**Interfaces:**
- Consumes: Task 2 `createQlControl`（takeOver/handBack/ctlStatus）；Task 1 桥 handler 注册点（本任务不加桥命令，条的按钮走渲染 IPC 不走管道）。
- Produces:
  - `src/ql-bridge-preload.js`（sandboxed preload，Electron 默认 contextIsolation:true/sandbox:true，不显式关）：
    - 文档启动即 `ipcRenderer.send('ql-ctl-hello')`；main 以 `event.sender` 反查 tabId（遍历 qlViews._views 匹配 webContents）后应答当前状态 `{show:boolean, ownership, taskName, pageTitle}`；show=false（用户页无任务）时 preload 什么都不注入。
    - main 状态变化经 `webContents.send('ql-ctl-state', state)` 推送；preload 按 state 增删改 overlay。
    - **遮罩**：fixed inset-0、零 tint（背景全透明）、z-index 2147483647；agent 模式拦全部输入——pointerdown/wheel/keydown capture 阶段 preventDefault+stopPropagation；首次拦截点击弹一次性轻提示 `'围观中——点「接管」即可操作'`（每文档一次，2.5s 自隐）。
    - **边缘提示环**（仅 agent 模式）：2px 渐变描边（内阴影 border-image 或四层 box-shadow inset）+ 极淡边缘晕影；颜色取 `src/renderer/style.css` :root 主色常量（执行时从该文件抄实际值，注释标来源行号）。
    - **底部条**：页面底部居中浮动深色 pill（参考 ego 截图语义）；上行=标签标题（taskName||pageTitle）；下行=状态文案（ownership=agent→`'🤖 Agent 正在控制'`、user→`'你已接管'`）；右侧按钮「接管」↔「归还 agent」+「停止任务」；条在遮罩之上、两模式始终可点。按钮动作：`contextBridge.exposeInMainWorld('__qlBridgeCtl', { takeOver(), handBack(), stopTask() })` → `ipcRenderer.send('ql-ctl-action', {action})`。
    - 导航后自动重注入：preload 每文档重跑，hello 往返即恢复；页面自身 CSS 冲突对策：全部关键样式内联 style + `!important`，容器 id 用 `ql-bridge-*` 前缀。
  - `src/ql-views.js`：`open(tabId, url)` 的 webPreferences 加 `preload: path.join(__dirname, 'ql-bridge-preload.js')`（所有 view 挂；无任务页面 preload 静默）。
  - main.js ctl IPC：`ql-ctl-hello`（应答状态）、`ql-ctl-action`（takeOver→control.takeOver+推状态+`wc.focus()` 焦点进页面；handBack→control.handBack+推状态+主窗 `win.webContents.focus()` 焦点回终端；stopTask→按 task.termId 反查 `terms.get(termId).proc.write('\x03')`）；ownership 变化（agentGate 放行用户页翻转、finish 释放）时 main 主动推 `ql-ctl-state` 到对应 view。
  - **焦点探测步骤（spec builder-note 遗留）**：smoke 里探测 Electron 45 `view.webContents` 是否有 blur/不可聚焦 API（`typeof wc.blur`、`view.setFocusable`）；有 setFocusable → agent 模式 `setFocusable(false)`、接管时 true；没有 → 维持"不主动 focus + 遮罩拦输入 + 页面加载后 wc 不获焦"现状并在代码注释记录探测结果。键盘归终端以探测结论为准。
- [ ] **Step 1: 写 `src/ql-bridge-preload.js` + ql-views 挂接 + main IPC**（DOM 注入无单测基建，本任务验证=smoke，与计划①渲染层先例一致）。
- [ ] **Step 2: smoke `scripts/ql-ctl-smoke.js`** — 隐藏窗 + createQlViews（带 preload）+ main 侧 ctl handler 桩：load 本地 fixture 页 → 发 hello 应答 `{show:true, ownership:'agent', taskName:'t'}` → `executeJavaScript` 断言 `document.getElementById('ql-bridge-mask')` 与底部条存在、条含「接管」「停止任务」按钮、状态文案 `'🤖 Agent 正在控制'` → 模拟 action takeOver → 断言遮罩隐藏、文案变 `'你已接管'` → 焦点探测结果打印 → `CTL SMOKE PASS` exit 0。
- [ ] **Step 3: 跑 `node --test tests/`** — Expected: 74/74 不回归。
- [ ] **Step 4: Commit + 推送** — `git add src/ql-bridge-preload.js src/ql-views.js src/main.js scripts/ql-ctl-smoke.js && git commit -m "feat(桥⑤): 遮罩+底部控制条（preload 注入，接管/归还/停止）"`。

---

### Task 6: 任务语义接线 + 渲染进程 agent 标签 + 端到端 smoke

**Files:**
- Modify: `src/main.js`（桥 handler 全命令接线；agent 页创建流；finish/viewGone/closeTaskPage 副作用执行；stop-task）
- Modify: `src/renderer/quicklook.js`（agent 标签=隐藏 view+任务名；点击显示+贴面板；彻底关闭→control 钩子）
- Create: `scripts/ql-task-smoke.js`

**Interfaces:**
- Consumes: Task 1–5 全部模块（bridge/control/snapshot/cdp/ops/preload）。
- Produces:
  - 桥命令面（handler 分发，全部先过 `control.agentGate` 除标注外）：
    - `ping`（Task 1）
    - `task.create {name}` → `{taskId}`（termId 自动绑定）
    - `task.finish {task?, keep?}` → `{effects 执行结果}`（task 缺省=termId 绑定任务）
    - `task.status {task?}` → `ctlStatus` 聚合 `{tasks:[…], pages:[…]}`（**不过 agentGate**——agent 轮询控制状态用）
    - `tab.open {url, task?}` → `{tabId, label}`：隐藏 view（`qlViews.open` + `setVisible(false)`）+ origin='agent' 挂页 + 渲染进程建 🤖 标签（emit `ql:event {type:'agent-tab', tabId, url, taskName}`）
    - `tab.close {tab?, task?}` → 隐藏回后台（不销毁，内存策略）；`tab.list {task?}` → `[{tabId,label,url,title,ownership,visible}]`（**不过 agentGate**；visible 由 main 维护的可见集合提供——agent-tab 创建=false、标签点击显示=true、隐藏=true）
    - `snapshot {page?, task?, scope?, root?, includeStableLocator?}` → `{text, pages:[{label,tabId}]}`；page 接受 `p<N>`（任务内解析成 tabId）或 tabId
    - `click {page?, target}` / `type {page?, target, text}` / `navigate {page?, url}` / `wheel {page?, dx,dy}` / `js {page?, code}` / `cdp {page?, method, params?}`——page 解析同上；操作全部先 `agentGate`（用户页首触先 `agentTouch` 翻转并推遮罩/条状态，再执行）
    - 错误一律 `{ok:false,error}`，文案用 Task 2/4 定格串。
  - main 副作用执行器：`applyEffects(effects)` —— `closeView`→qlViews.close+渲染进程删标签（emit `ql:event {type:'tab-removed', tabId}`）；`releasePage`→推 `ql-ctl-state {show:ownership==='agent'…}` 到 preload + 渲染进程更新（标签转用户态展示）。
  - 钩子：ql-views `view-gone` → `control.viewGone(tabId)` + 渲染进程标签错误态；渲染进程"彻底关闭"agent 页 → IPC `ql:ctlPageClose {tabId}` → `control.closeTaskPage` + applyEffects。
  - **ownership 变化双路推送**：main 在翻转/释放时既向 view 的 webContents 推 `ql-ctl-state`（preload 遮罩/条），也经现有 `emit`（ql:event）向渲染进程发 `{type:'ctl-state', tabId, ownership, taskName}`（标签视觉）。
  - 渲染进程（quicklook.js）：`agent-tab` 事件 → 建 item `{id, kind:'web', view:true, url, agent:true, taskName, loading:true}`（隐藏 view，不进 active）；`qlTitle` agent 项优先 `it.taskName`；标签点击 → `setVisible(true)` + 走现有 view 标签激活路径（qlActivate/qlPlace/qlSyncBounds）；后台列表项标题显示任务名；`tab-removed` → 移除 item。用户页被翻转（`ctl-state` ownership=agent）→ 标签加 agent 视觉（bot 图标），**不改任务名**。
- [ ] **Step 1: main.js 接线** — ensureQlBridge 的 handler 从 ping 桩扩到全命令面（按 Produces 分发）；副作用执行器；三个钩子（view-gone/page-close/finish）。`node --check src/main.js`。
- [ ] **Step 2: quicklook.js 渲染接线** — agent-tab/tab-removed 事件、qlTitle 任务名、点击显示路径、后台列表标题、ctl-state 视觉。`node --check src/renderer/quicklook.js`。
- [ ] **Step 3: 端到端 smoke `scripts/ql-task-smoke.js`** — 独立 electron 脚本：隐藏 win + qlViews + control + cdp/ops/snapshot + 桥服务器（QL_BRIDGE_PIPE 测试名）+ 本地 http server  serve fixtures；child_process 经 **真 CLI** 跑全链：`ping` → `task.create --name 验收` → `tab.open --url <fixture>` → 等 loaded → `snapshot --task 验收 --page p1` → `click --target <ref>` → `js` 断言 DOM 变化 → 用户页翻转路径（linkUserPage 桩）→ `task.finish --keep …` → `tab.list`/`task.status` 断言终态 → 打印 `TASK SMOKE PASS` exit 0。
- [ ] **Step 4: 跑 `node --test tests/` + 全部 smoke** — Expected: 单测 74/74；ql-view/ql-snapshot/ql-ops/ql-ctl/ql-task 五个 smoke 全 PASS。
- [ ] **Step 5: 手动验收清单（交用户，照计划①先例）** — 重启 cli-desk；终端里用 CLI 走真流程：task create → tab.open 一个真实网页 → 🤖 标签出现（任务名）→ 点标签显示+贴面板 → 遮罩拦输入+边缘环+底部条 → 「接管」可操作、「归还 agent」恢复 → 「停止任务」终端收到 Ctrl+C → agent 在 user 模式操作被拒（"用户正在操作"）→ task finish keep 语义（用户页保留、agent 页销毁）→ 关标签后 agent 命令报"任务已关闭"。
- [ ] **Step 6: Commit + 推送** — `git add src/main.js src/renderer/quicklook.js scripts/ql-task-smoke.js && git commit -m "feat(桥⑥): 任务语义接线+渲染进程 agent 标签+端到端 smoke"`。

---

## 计划③衔接（不在本计划内）

- ego 拆除（spec §9）：watcher/认领链、ego-helper.ps1 attach 链、EGO_DIRS、linkTarget 'ego'、覆盖摆位代码。
- 技能替换：ego-browser → 新技能（快照语法、控制语义、轮询约定：user 模式被拒后轮询 `task.status` 发现归还再重拍快照继续）。
- 计划①遗留待办见 `docs/superpowers/plans/2026-12-25-quicklook-embedded-view-layer.md`「遗留事项」节（URL 白名单已在 Task 4 navigate 落地一半，view-open-url 路径仍欠）。