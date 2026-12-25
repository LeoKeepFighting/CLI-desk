# CLI-desk 服务面板(Strata + Hindsight 集成)实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** CLI-desk 成为唯一入口:侧边栏"服务"分组 + 右侧状态面板,启停 Strata/Hindsight,启动序列、门禁、停止守卫、关闭流程按设计文档执行。

**Architecture:** 纯逻辑放 `src/services.js`(不 require electron,依赖注入 spawn/fetch/sleep,可用 `node --test` 单测);main.js 负责接线(IPC、轮询推送、关闭流程、守卫查 `terms.size`);渲染层加侧边栏分组和面板视图;preload 暴露 svc API。

**Tech Stack:** Electron 45 + node-pty + xterm(现有);新增零依赖(node 自带 fetch、node:test)。

**Spec:** `docs/superpowers/specs/2026-12-21-service-panel-design.md`

## Global Constraints

- 所有服务子进程隐藏启动:`spawn(..., { detached: true, stdio: 'ignore', windowsHide: true })`。
- 停止 = 按端口 netstat 找 PID,`taskkill /PID <pid> /T /F`(spawn,`windowsHide: true`)。
- 探针 fail-open:只有 ECONNREFUSED 算 `down`;超时/解析错算 `unknown`,门禁按"在跑"处理。
- Strata 启动命令(去掉 --open):
  `C:\Users\LeoD\AppData\Local\Strata\terminal\current\python\python.exe`
  `C:\Users\LeoD\AppData\Local\Strata\terminal\current\serve\server.py --engine strata --config E:\Strata\install\strata-qwen4-35b-a3b-ud-q4_k_xl.json --port 8080`
- Hindsight 启动:`cmd.exe /c "call env.bat && .venv\Scripts\hindsight-api.exe >> logs\server.log 2>&1"`,cwd `E:\Workstation\01-apps\hindsight`。
- 就绪判定:Strata `/health` 的 `loaded === true`;Hindsight `/health` 的 `status === 'healthy'`。
- UI 文案全中文,风格跟随现有界面。
- 不修改 Strata/Hindsight 自身文件;`start-clidesk.vbs` 只删 hindsight 预起那行。

## Review Focus

1. Strata 端口先于模型加载就绪 → 序列和门禁必须看 `/health` 的 `loaded=true`,不能只看端口;否则门禁提前解除,新会话连不上模型。(Task 1 序列测试 + Task 3 门禁)
2. 模型加载期间 CPU 饱和,探针超时 → fail-open:门禁不锁,面板标"异常"而不是"停止"。(Task 1 probeHealth 测试)
3. 有打开的会话终端时点停止 → 必须阻止并提示数量,服务不动。(Task 2 svc:stop 守卫 + Task 3 toast)
4. X 关闭:Strata 在跑 → 知情弹窗(含会话数);取消 = 一切不变;Strata 已停 → 直接关,顺带停 Hindsight 孤儿。(Task 2 关闭流程)
5. 用户用旧方式手动起 Strata → CLI-desk 只收养(端口探测),不重复启动;停止按钮仍能杀外部进程。(Task 1/2 收养语义)

---

### Task 1: src/services.js 纯逻辑 + 单元测试

**Files:**
- Create: `src/services.js`
- Test: `tests/services.test.js`

**Interfaces:**
- Consumes: 无(最底层模块,不 require electron)。
- Produces(后续任务依赖的精确签名):
  - `SERVICES`: `{ strata: { port: 8080, healthUrl: 'http://127.0.0.1:8080/health', ready(h) { return !!h && h.status === 'ok' && h.loaded === true; } }, hindsight: { port: 8888, healthUrl: 'http://127.0.0.1:8888/health', ready(h) { return !!h && h.status === 'healthy'; } } }`
  - `parsePidFromNetstat(text, port) -> number | null`(解析 `netstat -ano` 行 `TCP 127.0.0.1:8080 ... LISTENING 12776`,取 LISTENING 行末列 PID)
  - `probeHealth(url, { fetchImpl, timeoutMs = 2500 }) -> Promise<{ state: 'up' | 'down' | 'unknown', data?: object }>`(2xx 且 JSON 解析成功 = up 带 data;ECONNREFUSED = down;超时/其他 = unknown)
  - `readTail(file, maxBytes = 200000, maxLines = 30) -> string`(读文件末尾若干行,文件不存在返回 '')
  - `createManager({ spawn, killTree, fetchImpl, sleep, onEvent })` 返回:
    - `refresh() -> Promise<snapshot>`:并发 probe 两服务,更新快照并返回
    - `snapshot() -> { strata: { state, pid, health, since }, hindsight: { ... }, gateReady: boolean, gateReason: string }`,state ∈ `up|starting|down|unknown|error`(error = 启动超时/崩溃);gateReady = 两者都 `up`(unknown 视为不阻塞门禁=fail-open);gateReason 为中文(如 'Strata 启动中'、'Hindsight 启动中'、'Strata 启动失败'、'' )
    - `sequence() -> Promise<snapshot>`:strata 不在跑(down)就 spawn 启动它,轮询到 ready(间隔 3s,超时 300s → state 'error');ready 后对 hindsight 同样处理;返回最终 snapshot
    - `start(which)`:手动启动(同 sequence 里单服务逻辑)
    - `stop(which)`:netstat 找 PID → killTree;`stop('strata')` 成功后级联 `stop('hindsight')`
  - `spawn`/`killTree` 默认实现:spawn 用上述两条启动命令;killTree = `taskkill /PID <pid> /T /F`

- [ ] **Step 1: 写失败测试 `tests/services.test.js`**(node:test)

测试名与断言:
```js
test('parsePidFromNetstat 取 LISTENING 行末列 PID', ...)
// 样本: '  TCP    127.0.0.1:8080    0.0.0.0:0    LISTENING    12776\n  TCP    127.0.0.1:8888    ...    7232'
// parsePidFromNetstat(sample, 8080) === 12776;端口不存在 → null;TIME_WAIT 行不算
test('probeHealth: 2xx+JSON → up;ECONNREFUSED → down;超时 → unknown', ...)
// 注入假 fetchImpl
test('manager: 两服务 up → gateReady true, gateReason ""', ...)
// 注入假 fetchImpl 返回 ready 数据
test('manager: strata down 且注入 spawn 后 sequence 先起 strata 再起 hindsight', ...)
// 假 spawn 记录调用顺序;假 fetchImpl 按调用次数从 down 翻到 up;断言顺序 [strata, hindsight]
test('manager: probe unknown 不阻塞门禁(fail-open)', ...)
test('manager: stop(strata) 级联 stop(hindsight)', ...)
// 注入假 killTree 记录 [8080pid, 8888pid] 顺序
```

- [ ] **Step 2: 运行确认失败** — `node --test tests/services.test.js`,Expected: FAIL(require 不存在)
- [ ] **Step 3: 实现 `src/services.js`** — 按上面签名;路径常量放文件顶部(`STRATA_PY`、`STRATA_CFG`、`HINDSIGHT_DIR`);manager 内部状态机简单直白(一个对象存每服务 state/pid/since)。
- [ ] **Step 4: 运行通过** — `node --test tests/services.test.js` 全绿。
- [ ] **Step 5: 提交** — `git add src/services.js tests/services.test.js docs/superpowers && git commit -m "服务管理核心模块(services.js)+ 单元测试"`

---

### Task 2: main.js 接线(IPC、轮询、启动序列、守卫、关闭流程)+ preload

**Files:**
- Modify: `src/main.js`
- Modify: `src/preload.js`

**Interfaces:**
- Consumes: Task 1 的 `createManager`、`SERVICES`、`readTail`。
- Produces(preload API,渲染层依赖):
  - `api.svcGet() -> snapshot`
  - `api.svcStart(which)`
  - `api.svcStop(which) -> { ok: true } | { ok: false, reason: 'sessions', count } | { ok: false, error }`
  - `api.svcDetail(which) -> { strata: { metrics, status, log }, hindsight: { health, banks, log } }`(按 which 取对应字段)
  - `api.onSvcStatus(cb)`,主进程每 3s `send('svc:status', snapshot)`

- [ ] **Step 1: main.js 创建 manager 并接线**

`const services = require('./services');` 在文件顶部;`whenReady` 里:`svcManager = services.createManager({ onEvent: ... })`,调 `svcManager.sequence()`(不 await,不阻塞窗口),`setInterval(() => svcManager.refresh().then(s => send('svc:status', s)), 3000)`。IPC:
```js
ipcMain.handle('svc:get', () => svcManager.snapshot());
ipcMain.handle('svc:start', (_e, which) => svcManager.start(which));
ipcMain.handle('svc:stop', (_e, which) => {
  if (terms.size > 0) return { ok: false, reason: 'sessions', count: terms.size }; // 停止守卫
  return svcManager.stop(which).then(() => ({ ok: true }));
});
ipcMain.handle('svc:detail', (_e, which) => { /* strata: fetch 8080/metrics + /status + readTail(config json 的 log 路径);hindsight: fetch 8888/health + /v1/default/banks + readTail(hindsight/logs/server.log) */ });
```
svc:detail 的 fetch 用 `services` 导出的 fetchImpl 默认全局 fetch,超时 2.5s,失败返回 `{ error }` 不抛异常。

- [ ] **Step 2: 改写 `win.on('close')`(main.js:685-705)**

新逻辑(替换现有 terms.size 弹窗块,保留 ego closeall 块):
```js
let reallyClose = false;
win.on('close', e => {
  if (reallyClose) return;
  const strataUp = svcManager.snapshot().strata.state === 'up';
  if (strataUp) {
    const r = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['取消', '停止引擎并关闭'], defaultId: 0, cancelId: 0,
      title: '确认关闭',
      message: 'Strata 引擎正在运行。',
      detail: terms.size > 0 ? `还有 ${terms.size} 个会话在运行,关闭应用会中断它们。` : '停止引擎会连带停止 Hindsight。',
    });
    if (r === 0) { e.preventDefault(); return; }
    e.preventDefault();
    svcManager.stop('strata').catch(() => {}).finally(() => { reallyClose = true; win.close(); });
    return;
  }
  if (terms.size > 0) { /* 保留原会话确认弹窗原样 */ }
  // Strata 已停:顺带停 Hindsight 孤儿,再走原关闭路径
  if (svcManager.snapshot().hindsight.state === 'up') svcManager.stop('hindsight').catch(() => {});
});
```
注意 `stop()` 在关闭路径不受守卫阻挡(会话随应用关,知情选择)。

- [ ] **Step 3: preload.js 加四个方法** — 按 Interfaces 块的名字,照现有 `ipcRenderer.invoke/on` 风格。
- [ ] **Step 4: 手动验证主进程行为** — 启动应用(`npm start`),DevTools console 确认:无 svc 报错;两服务在跑时 snapshot 两绿;`api.svcStop('strata')` 在开着会话终端时返回 `{ok:false, reason:'sessions'}`;关掉会话后点 X → 弹窗 → 取消后应用还在、服务还在跑。
- [ ] **Step 5: 提交** — `git add src/main.js src/preload.js && git commit -m "主进程接线:服务 IPC、启动序列、停止守卫、关闭流程"`

---

### Task 3: 渲染层(侧边栏服务分组、状态面板、门禁)

**Files:**
- Modify: `src/renderer/index.html`
- Modify: `src/renderer/app.js`
- Modify: `src/renderer/style.css`

**Interfaces:**
- Consumes: Task 2 的 `api.svcGet/svcStart/svcStop/svcDetail/onSvcStatus`。
- Produces: DOM 结构供样式和后续调整引用:
  - `#svc-nav`(index.html,放在 `.side-actions` 和 `#section-head` 之间):两条 `.svc-row[data-svc=strata|hindsight]`,含状态点 `.svc-dot` + 名字 + 状态文字
  - `#svc-view`(index.html,放在 `#stage` 内 `#terms` 之后):服务视图容器
  - `openServiceView(which | null)`(app.js):which 非空 → 隐藏 `#home`/`#terms`、显示 `#svc-view`;null → 恢复(点项目/会话行时调)
  - `svcReady()`(app.js):`svcState && svcState.gateReady`

- [ ] **Step 1: index.html 加两个容器** — `#svc-nav` 和 `#svc-view`(都先空,内容 JS 渲染)。
- [ ] **Step 2: app.js 服务导航 + 状态推送**

`api.onSvcStatus(s => { svcState = s; renderSvcNav(); applySvcGate(); })`;初始化 `api.svcGet()`。`renderSvcNav()` 渲染两条行,状态点 class:up=绿 / starting=黄 / down=红 / error=红 / unknown=灰(异常)。点击行 → `openServiceView(which)`;再点同一行或点项目树 → `openServiceView(null)`。

- [ ] **Step 3: app.js 面板渲染**

`openServiceView(which)` 里:每 2s 调 `api.svcDetail(which)`(关视图时 clearInterval)。Strata 面板:头部(模型名 + 状态 + [启动][停止] 按钮)、瓦片网格(速度 tok_s、GPU 利用率、显存 gpu_mem_used/gpu_mem_total、温度、功耗、RAM、磁盘读)、context fill(live.prompt_total / engine.max_context 或 conversation_cache 口径,取 live)、VRAM 专家数(engine.expert_slots/experts)、最近请求表(`metrics.requests` 取前 12 条,列:时间/状态/prompt/reused/output/tok_s/时长,字段名以实际 /metrics 为准:time/status/prompt_tokens/reused/output_tokens/tok_s/duration,实现时打印一次确认)、日志尾。Hindsight 面板:健康状态、db 连接池(in_use/max/idle)、banks 列表、日志尾、[启动][停止]。
启动/停止按钮:`api.svcStop(which)` 返回 `reason:'sessions'` → toast `N 个会话正在运行,请先关闭会话`;成功 → toast。

- [ ] **Step 4: app.js 门禁 `applySvcGate()`**

`svcReady()` 为 false 时:`#btn-new` 加 `disabled` + title 显示 `svcState.gateReason`;home 视图里的新建按钮(app.js:450 附近 `home.innerHTML` 里的按钮)同样 disabled;`.sess` 行加 `.svc-blocked` class,并在会话行点击委托里 `if (!svcReady()) { toast(gateReason); return; }`。恢复后立即解除。**门禁只挡 UI 入口,不改 `newSessionIn` 内部**(自检脚本 CCS_SELFTEST 直接调它,不被挡)。

- [ ] **Step 5: style.css** — `.svc-nav` 行样式(参考 `.nav-item`)、`.svc-dot` 四色、面板瓦片网格(grid,参考 TUI 布局)、`.svc-blocked`(半透明 + cursor:not-allowed)、面板表格样式。深浅色都走现有 CSS 变量。

- [ ] **Step 6: 手动验证 UI** — 两服务在跑:侧边栏见两个绿点;点 Strata → 面板显示瓦片数据(速度非 0 当有请求时);点 Hindsight → health 绿。停一个服务 → 红点、门禁生效(新建按钮 disabled、点会话行 toast)。全部起来 → 解除。
- [ ] **Step 7: 提交** — `git add src/renderer && git commit -m "服务面板 UI:侧边栏分组、状态面板、门禁"`

---

### Task 4: vbs 简化 + 端到端验证

**Files:**
- Modify: `start-clidesk.vbs`

- [ ] **Step 1: vbs 删掉 hindsight 预起那行**(第 5 行 `sh.Run "cmd /c E:\Workstation\01-apps\hindsight\start-hindsight.bat", 0, True`),只留启动 CLI-desk。
- [ ] **Step 2: 端到端(服务全停)** — 手动停掉两服务(taskkill),双击 vbs 启动 CLI-desk:侧边栏黄点"启动中"→ 新建/恢复禁用 → Strata 就绪后 Hindsight 自动起 → 绿点、门禁解除。全程无新窗口弹出。
- [ ] **Step 3: 端到端(停止与守卫)** — 面板停止 Strata → 提示先关会话(开着一个会话时);关会话后再停 → 两服务都停、门禁重新生效;X 关闭 → 弹窗选"停止引擎并关闭" → 应用退出、无残留进程(tasklist 查 server.py/hindsight-api)。
- [ ] **Step 4: 端到端(旧方式收养)** — 用旧 bat 手动起 Strata,再开 CLI-desk:不重复启动,面板绿点;面板停止按钮能杀外部进程。
- [ ] **Step 5: 提交** — `git add start-clidesk.vbs && git commit -m "vbs 不再预起 hindsight,CLI-desk 统一管理"`