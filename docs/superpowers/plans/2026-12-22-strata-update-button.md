# Strata 检查更新按钮 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 CLI-desk 的 Strata 面板加「检查更新」按钮，手动检查 Strata 引擎/Control 更新并自行决定是否执行更新。

**Architecture:** `src/services.js` 新增纯函数（解析检查 JSON、判断有无更新）和 `runStrataUpdate`（spawn `strata.cmd`，DI 可测）；`src/main.js` 维护更新状态机并暴露两个 IPC（检查、更新，更新前弹确认框）；状态随现有 `svcDetail('strata')` 轮询下发，`src/renderer/app.js` 渲染。全手动触发，无定时器。

**Tech Stack:** Electron 45（主进程 CommonJS）、node --test（仅测 services.js，仓库现有模式）、Strata 终端版 CLI（`strata update --check/--output json/--yes --stop-model --start-again`）。

**Spec:** `docs/superpowers/specs/2026-12-22-strata-update-button-design.md`

## Global Constraints

- Strata CLI 路径固定：`C:\Users\LeoD\AppData\Local\Strata\terminal\current\bin\strata.cmd`（与 services.js 现有 STRATA_PY 同根）。
- .cmd 必须经 `cmd.exe /c` 运行；spawn 一律 `windowsHide: true`。
- 代理仅在 `svcManager.snapshot().clash.state === 'up'` 时注入 `services.proxyEnvFor(true)`（feed 在 GitHub，直连不通）。
- 超时：检查 90 秒，更新 30 分钟（`timeoutMs` 传入，不写死在函数里）。
- 输出累积上限 20000 字符（`slice(-20000)`），防止长输出撑爆内存。
- UI 文案全中文；复用现有 CSS 类（`btn btn-secondary`、`svc-tile`、`svc-log`、`svc-head`），不新增样式文件。
- 更新区仅在 `process.platform === 'win32'` 渲染（渲染层用 `state.platform`，来自 `sessions:get`）。
- 不新增依赖；不改现有启动/停止/门禁逻辑。

## Review Focus

- `strata.cmd` 不存在或 spawn 失败 → 面板显示错误文本，不能静默无反应（Task 1 `runStrataUpdate` error 路径有测试；Task 3 人工确认渲染）。
- feed 网络卡死 → 90s 超时杀进程、面板报错（Task 1 超时测试；Task 3 人工）。
- 检查中/更新中重复点击 → 主进程状态机返回 `{ok:false, reason:'busy'}`，渲染层按钮同时 disabled（Task 2 守卫；Task 3 冒烟第 6 项双击验证）。
- Clash 未运行 → 不注入代理，feed 拉取失败的报错原样进面板（Task 2 env 选择；Task 3 冒烟第 4 项）。
- 面板 2s 轮询整体重绘 → 更新中状态/输出不能被冲掉：状态全走 `svcDetail` 数据（Task 2/3 结构保证）；真实输出滚动留给用户自行执行更新时观察（冒烟不真跑更新，会中断会话）。

---

### Task 1: services.js — 解析、判断、spawn 运行器（TDD）

**Files:**
- Modify: `src/services.js`（文件尾部、`module.exports` 之前加函数；exports 追加）
- Test: `tests/services.test.js`（追加）

**Interfaces:**
- Consumes: 无（纯新增）
- Produces:
  - `STRATA_CLI: string`（常量，上面的固定路径）
  - `parseUpdateCheck(text: string) -> object | null`
  - `updateAvailable(check: object | null) -> boolean`
  - `runStrataUpdate(args: string[], opts?: { spawnImpl, env, timeoutMs, onOutput }) -> Promise<{ code: number|null, output: string, error: string }>`
  - 四个都加进 `module.exports`

- [ ] **Step 1: 写失败测试** — 追加到 `tests/services.test.js`：

```js
test('parseUpdateCheck: 纯 JSON → 对象;前有杂讯行 → 取 JSON 段;垃圾/空 → null', () => {
  assert.deepStrictEqual(services.parseUpdateCheck('{"a":1}'), { a: 1 });
  assert.deepStrictEqual(services.parseUpdateCheck('Reading feed...\n{"a":1}\n'), { a: 1 });
  assert.strictEqual(services.parseUpdateCheck('not json'), null);
  assert.strictEqual(services.parseUpdateCheck(''), null);
});
test('updateAvailable: control available 或 shape engine 非 current → true;否则 false', () => {
  assert.strictEqual(services.updateAvailable(null), false);
  assert.strictEqual(services.updateAvailable({ control: { status: 'current' }, shape_engines: [] }), false);
  assert.strictEqual(services.updateAvailable({ control: { status: 'available' } }), true);
  assert.strictEqual(services.updateAvailable({ control: { status: 'current' }, shape_engines: [{ status: 'available' }] }), true);
});
test('runStrataUpdate: exit 0 → {code:0,output};exit 非0 → code;spawn error → {code:null,error}', async () => {
  const fake = (exitCode, chunks, fail) => (file, args, opts) => {
    const { EventEmitter } = require('node:events');
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    setTimeout(() => {
      if (fail) child.emit('error', new Error('ENOENT'));
      else {
        for (const c of chunks) { child.stdout.emit('data', Buffer.from(c)); child.stderr.emit('data', Buffer.from(c)); }
        child.emit('exit', exitCode);
      }
    }, 5);
    child.spawnArgs = args; child.spawnFile = file;
    return child;
  };
  let r = await services.runStrataUpdate(['update', '--check'], { spawnImpl: fake(0, ['{"ok":true}']), timeoutMs: 1000 });
  assert.strictEqual(r.code, 0); assert.match(r.output, /"ok":true/); assert.strictEqual(r.error, '');
  r = await services.runStrataUpdate(['update'], { spawnImpl: fake(7, ['exit7']), timeoutMs: 1000 });
  assert.strictEqual(r.code, 7);
  r = await services.runStrataUpdate(['update'], { spawnImpl: fake(0, [], true), timeoutMs: 1000 });
  assert.strictEqual(r.code, null); assert.match(r.error, /ENOENT/);
});
test('runStrataUpdate: 超时 → kill 并返回 error:"timeout"', async () => {
  const { EventEmitter } = require('node:events');
  await new Promise(resolve => {
    services.runStrataUpdate(['update'], {
      timeoutMs: 30,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        child.kill = () => { child.killed = true; child.emit('exit', null); resolve(); };
        setTimeout(() => child.kill(), 50);
        return child;
      },
    });
  });
});
test('runStrataUpdate: onOutput 收到增量块;输出累积截断到 20000 字符', async () => {
  const got = [];
  const { EventEmitter } = require('node:events');
  const big = 'x'.repeat(15000);
  await services.runStrataUpdate(['update'], {
    timeoutMs: 1000,
    onOutput: c => got.push(c),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setTimeout(() => { child.stdout.emit('data', Buffer.from(big)); child.stdout.emit('data', Buffer.from(big)); child.emit('exit', 0); }, 5);
      return child;
    },
  }).then(r => { assert.ok(got.length >= 1); assert.ok(r.output.length <= 20000); });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test tests/services.test.js`
Expected: 新测试 FAIL（`services.parseUpdateCheck is not a function` 等）

- [ ] **Step 3: 实现** — 在 `src/services.js` `module.exports` 之前加：

```js
const STRATA_CLI = 'C:\\Users\\LeoD\\AppData\\Local\\Strata\\terminal\\current\\bin\\strata.cmd';
// --output json 的 stdout 可能夹杂讯行:从第一个 { 起解析,失败返回 null
function parseUpdateCheck(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  if (i < 0) return null;
  try { const v = JSON.parse(s.slice(i)); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
// 有无可用更新:Control 可更新,或任一模型引擎不是 current
function updateAvailable(check) {
  if (!check || typeof check !== 'object') return false;
  if (check.control && check.control.status === 'available') return true;
  return Array.isArray(check.shape_engines) && check.shape_engines.some(e => e && e.status !== 'current');
}
// 跑 strata update <args>:cmd.exe /c strata.cmd;收集 stdout+stderr;超时 kill。
// 返回 { code, output, error };spawn 失败/超时 code 为 null,error 有值。
function runStrataUpdate(args, { spawnImpl, env, timeoutMs = 90000, onOutput } = {}) {
  return new Promise(resolve => {
    let child, out = '', done = false, timer = null;
    const finish = (code, error) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      resolve({ code, output: out.slice(-20000), error: error || '' });
    };
    try {
      const doSpawn = spawnImpl || ((file, a, opts) => cpSpawn(file, a, opts));
      child = doSpawn('cmd.exe', ['/c', STRATA_CLI, ...args], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(env || {}) },
      });
    } catch (err) { finish(null, String((err && err.message) || err)); return; }
    const onData = d => { const s = String(d); out += s; if (onOutput) try { onOutput(s); } catch { } };
    child.stdout && child.stdout.on('data', onData);
    child.stderr && child.stderr.on('data', onData);
    child.on('error', err => finish(null, String((err && err.message) || err)));
    child.on('exit', code => finish(code, ''));
    timer = setTimeout(() => { try { child.kill(); } catch { } finish(null, 'timeout'); }, timeoutMs);
  });
}
```

`module.exports` 追加：`STRATA_CLI, parseUpdateCheck, updateAvailable, runStrataUpdate`。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test tests/services.test.js`
Expected: 全部 PASS（含原有测试）

- [ ] **Step 5: Commit**

```bash
git add src/services.js tests/services.test.js
git commit -m "services: strata update 检查解析/可用性判断/spawn 运行器"
```

---

### Task 2: main.js — 更新状态机 + IPC + svcDetail 下发

**Files:**
- Modify: `src/main.js`（「后台服务」段落，`svc:metrics` handler 之后加）

**Interfaces:**
- Consumes: Task 1 的 `services.runStrataUpdate(args, {env, timeoutMs, onOutput})`、`services.parseUpdateCheck(text)`；现有 `svcManager.snapshot()`、`services.proxyEnvFor(true)`、`dialog`
- Produces:
  - IPC `strata:updateCheck` → `Promise<{ok:true, check}|{ok:false, reason?:'busy', error?:string}>`
  - IPC `strata:updateRun` → `Promise<{ok:true}|{ok:false, reason?:'busy'|'canceled', error?:string, code?:number|null}>`
  - `svcDetail('strata')` 响应新增字段 `update: { checking, check, checkError, checkTime, updating, output, result }`（`result: null | {ok, code, error, time}`）

- [ ] **Step 1: 实现状态机与两个 handler** — 在 `src/main.js` 的 `ipcMain.handle('svc:metrics', ...)` 之后加：

```js
// ---------- Strata 更新(手动:检查 → 确认 → 执行) ----------
const strataUpdate = { checking: false, check: null, checkError: '', checkTime: 0, updating: false, output: '', result: null };
const updateProxyEnv = () => (svcManager.snapshot().clash.state === 'up' ? services.proxyEnvFor(true) : {});
async function doStrataUpdateCheck() {
  if (strataUpdate.checking || strataUpdate.updating) return { ok: false, reason: 'busy' };
  strataUpdate.checking = true; strataUpdate.checkError = '';
  try {
    const r = await services.runStrataUpdate(['update', '--check', '--output', 'json'], { env: updateProxyEnv(), timeoutMs: 90000 });
    const parsed = services.parseUpdateCheck(r.output);
    if (r.error || !parsed) {
      strataUpdate.check = null;
      strataUpdate.checkError = r.error === 'timeout' ? '检查超时(90 秒)' : (r.error || '无法解析检查结果');
      return { ok: false, error: strataUpdate.checkError };
    }
    strataUpdate.check = parsed; strataUpdate.checkTime = Date.now();
    return { ok: true, check: parsed };
  } finally { strataUpdate.checking = false; }
}
ipcMain.handle('strata:updateCheck', () => doStrataUpdateCheck());
ipcMain.handle('strata:updateRun', async () => {
  if (strataUpdate.updating || strataUpdate.checking) return { ok: false, reason: 'busy' };
  const r = dialog.showMessageBoxSync(win, {
    type: 'warning', title: '更新 Strata', buttons: ['更新', '取消'], defaultId: 1, cancelId: 1,
    message: '现在执行 Strata 更新?',
    detail: '更新若需停模型,当前正在进行的对话会中断;更新完会按原配置自动重启。',
  });
  if (r !== 0) return { ok: false, reason: 'canceled' };
  strataUpdate.updating = true; strataUpdate.output = ''; strataUpdate.result = null;
  try {
    const res = await services.runStrataUpdate(['update', '--yes', '--stop-model', '--start-again', '--output', 'json'], {
      env: updateProxyEnv(), timeoutMs: 30 * 60000,
      onOutput: chunk => { strataUpdate.output = (strataUpdate.output + chunk).slice(-20000); },
    });
    strataUpdate.result = { ok: res.code === 0, code: res.code, error: res.error || (res.code === 0 ? '' : '更新失败(退出码 ' + res.code + ')'), time: Date.now() };
    return { ok: strataUpdate.result.ok, code: res.code, error: strataUpdate.result.error };
  } finally { strataUpdate.updating = false; }
});
```

`svcDetail` 的 strata 分支返回对象里加一行：

```js
update: { checking: strataUpdate.checking, check: strataUpdate.check, checkError: strataUpdate.checkError, checkTime: strataUpdate.checkTime, updating: strataUpdate.updating, output: strataUpdate.output, result: strataUpdate.result },
```

注意：`strataUpdate` 状态机声明要放在 `svcDetail` 函数之前（`svcDetail` 引用它），handler 放 `svc:metrics` 之后没关系——把 const 声明挪到 `async function svcDetail` 定义之前即可。

- [ ] **Step 2: 验证**

Run: `node --check src/main.js && node --test tests/`
Expected: 语法通过、现有测试全 PASS

- [ ] **Step 3: Commit**

```bash
git add src/main.js
git commit -m "main: Strata 更新状态机与检查/执行 IPC"
```

---

### Task 3: preload + 渲染层 — 面板更新区

**Files:**
- Modify: `src/preload.js`（svc 段落后加两行）
- Modify: `src/renderer/app.js`（`strataPanelHTML`、`bindSvcButtons`）

**Interfaces:**
- Consumes: Task 2 的 IPC `strata:updateCheck` / `strata:updateRun`；`svcDetail('strata')` 的 `d.update` 字段；Task 1 的 `services.updateAvailable`（渲染层不能 require services——判断逻辑在渲染层用等价实现：`u.check.control.status === 'available' || (u.check.shape_engines || []).some(e => e.status !== 'current')`）
- Produces: `api.strataUpdateCheck()`、`api.strataUpdateRun()`；面板更新区 UI

- [ ] **Step 1: preload 加 API** — `src/preload.js` 在 `strataMetrics` 行后加：

```js
strataUpdateCheck: () => ipcRenderer.invoke('strata:updateCheck'),
strataUpdateRun: () => ipcRenderer.invoke('strata:updateRun'),
```

- [ ] **Step 2: 渲染更新区** — `src/renderer/app.js`：

新增函数（放在 `strataPanelHTML` 之前）：

```js
// Strata 更新区:检查按钮 + 结果卡片 + 更新按钮/进度。状态全来自主进程(d.update),轮询重绘不丢。
function strataUpdateHTML(u) {
  if (!u) return '';
  const busy = u.checking || u.updating;
  const head = `<div class="svc-head"><span class="svc-title">更新</span>
    <button class="btn btn-secondary" data-strata-check ${busy ? 'disabled' : ''}>${u.checking ? '检查中…' : '检查更新'}</button>
    ${u.check && !busy && strataHasUpdate(u.check) ? '<button class="btn btn-secondary" data-strata-run>立即更新</button>' : ''}</div>`;
  let body = '';
  if (u.checkError) body = `<div class="svc-log">${esc('检查失败:' + u.checkError)}</div>`;
  else if (u.check) {
    const eng = (u.check.shape_engines || []).map(e =>
      svcTile(e.title || e.shape || '模型引擎', esc(e.installed || '—'), e.status === 'current' ? '已是最新' : '可更新 → ' + esc(e.offered || ''))).join('');
    const c = u.check.control || {};
    const ctl = svcTile('Control', esc(c.installed || '—'), c.status === 'current' ? '已是最新' : c.status === 'available' ? '可更新 → ' + esc(c.offered || '') : esc(c.status || ''));
    body = `<div class="svc-grid">${eng}${ctl}</div>`;
  }
  if (u.updating) body += `<pre class="svc-log">${esc((u.output || '').slice(-4000)) || '更新中…'}</pre>`;
  if (u.result) body += `<div class="svc-sub">${u.result.ok ? '更新完成' : esc('更新失败:' + (u.result.error || ''))}</div>`;
  return head + body;
}
const strataHasUpdate = c => !!(c.control && c.control.status === 'available') || (Array.isArray(c.shape_engines) && c.shape_engines.some(e => e && e.status !== 'current'));
```

`strataPanelHTML(d)` 的返回值里，`head` 之后插入（仅 Windows）：

```js
  const upd = (state && state.platform === 'win32') ? strataUpdateHTML(d.update) : '';
```

并把最终 return 改为 `return head + upd + state行...`（即原有 head 之后、state/grid/table 之前；`!d.metrics` 的早退分支也要带上 upd：`return head + upd + ...`）。

`bindSvcButtons()` 里加：

```js
  document.querySelectorAll('[data-strata-check]').forEach(b => { b.onclick = async () => {
    const r = await api.strataUpdateCheck();
    if (r && !r.ok && r.reason === 'busy') toast('更新操作进行中,请稍候');
    // 成功/失败都由 2s 轮询把最新 d.update 渲染出来
  }; });
  document.querySelectorAll('[data-strata-run]').forEach(b => { b.onclick = async () => {
    toast('更新中…下载可能需要几分钟');
    const r = await api.strataUpdateRun();
    if (r && r.reason === 'canceled') return;
    if (r && !r.ok) toast('更新失败:' + (r.error || ''));
  }; });
```

- [ ] **Step 3: 验证**

Run: `node --check src/preload.js && node --check src/renderer/app.js && node --test tests/`
Expected: 语法通过、测试全 PASS

- [ ] **Step 4: 人工冒烟**（需要用户在场的项由用户确认）

Run: `npm start`
逐项确认：
1. 侧边栏点 Strata → 面板出现「更新」区，只有「检查更新」按钮（无更新时）
2. 点「检查更新」→ 按钮变「检查中…」→ 几秒后出现结果卡片（模型引擎 0.1.84 已是最新；Control 可更新 → 0.1.87）+「立即更新」按钮
3. 点「立即更新」→ 弹确认框 → 点「取消」→ 无副作用
4. Clash 停掉再检查 → 报网络错误、原样显示（人工，可选）
5. 检查中连点「检查更新」两次 → 不重复发起，无异常（按钮 disabled + 主进程 busy 守卫）
6. 不真点「立即更新」执行（会中断当前会话）——执行路径由用户在方便时自行验证

- [ ] **Step 5: Commit**

```bash
git add src/preload.js src/renderer/app.js
git commit -m "面板:Strata 检查更新按钮与更新执行 UI"
```