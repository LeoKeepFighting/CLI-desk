# cli-desk 远程访问（手机远控）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 cli-desk 主进程内加一个局域网 sidecar（HTTP+WS）和一套手机 PWA，实现手机看会话进度、打字回复、开新会话派任务。

**Architecture:** 主进程新增 `src/remote-server.js`（无 Electron 依赖的工厂函数，照 `ql-bridge.js` 模式），通过注入的 ctx 对接现有 terms 状态机 / spawnClaude / PTY；PTY 字节流进新建的环形缓冲（回放）并经 WS 广播（实时）；手机输入经两步写入通道回注 TUI。PWA 静态资源由 sidecar 直出，xterm.js 从已有 node_modules 服务。

**Tech Stack:** Electron 45 CommonJS · node-pty · `ws`（MIT，新增）· `qrcode-generator`（MIT，新增）· @xterm/xterm 6 + addon-fit（已有）· 原生 JS PWA · node:test

**Spec:** `docs/superpowers/specs/2026-12-25-cli-desk-remote-design.md`（2026-12-25 用户已批；本计划从它论证）

## Global Constraints

- **只绑局域网**：绑定 `pickLanIp()`（第一个非 internal IPv4）；无 LAN IP → 记日志不启动，cli-desk 照常运行（ql-bridge.js:58-63 绑定失败不崩的先例）。禁止 0.0.0.0。
- **token**：`crypto.randomBytes(24).toString('base64url')`；持久化在 `config.remoteToken`，跨重启稳定；仅显式"重新生成"才换（换后 kickAll 踢旧连接）。
- **TUI 注入红线**：消息与 `\r` 必须分两次写、间隔 400ms（main.js:333-338 在案教训；同 chunk 的 \r 被粘贴逻辑吞掉）。所有回注（回复、新会话 prompt）都走这一条。
- **许可证**：AGPL 代码一律不进；新增依赖只允许 `ws`、`qrcode-generator`（均 MIT）。xterm 资产用已有 node_modules。
- **模块纪律**：`remote-*.js` 不得 `require('electron')`（照 ql-bridge.js，纯 node 可测）；main.js 只做薄接线。
- **测试**：`node --test tests/` 基线 105 全绿 + 本计划新增；不动既有 5 个 smoke 的通过状态。
- **范围红线**（spec 非目标）：不做审批、不做微信、不做 diff、不做公网中继。
- **仓库惯例**：直接在 main 上工作（用户约定，CLI-desk→origin/main）；每任务 commit 后按"改动即推"直接 `git push origin main`，不逐次问。commit message 用中文 conventional 风格（如 `feat(远程): …`）。
- **运维红线**：cli-desk 重启只走 `E:\Workstation\05-scripts\cli-desk-restart-detached.ps1` 且仅用户触发；产物全 E 盘。
- **固定值**：默认端口 `38231`；环形缓冲上限 `524288` 字符；snippet 截断 `120` 字符；哨兵 `'shift+tab'`；哨兵兜底 `20000`ms；\r 延迟 `400`ms；远程新会话 cols/rows `80/24`；WS 重连退避 1s/2s/4s/8s 封顶。

## Review Focus

计划测试不直接覆盖、但用户最容易撞上的输入类/失效模式（每条在 owning task 里有对应测试或验收步骤）：

1. **回放/实时接缝与断线重连**：会话中途接入、手机锁屏后重连——字节不丢不重（重连必须 clear 后重写回放）、WS 帧序保证。（Task 5 测试 + Task 9 验收步骤 5）
2. **token 失效**：重新生成后旧 WS 被踢（4001）、REST 一律 401、PWA 显示重新配对页而非死空白。（Task 5 测试 + Task 8 UI + Task 9 验收步骤 6）
3. **绑定失败**：端口被占 / 无 LAN IP → 只记日志不崩、可再次开关重试。（Task 4 测试 + Task 7 接线）
4. **cwd 不存在**：沿用 spawnClaude 现有行为（回退主目录 + 警告进流），手机能看到警告，不 500。（Task 7 接线 + Task 9 验收）
5. **双端同时输入**：输入共享不仲裁（spec 语义），但 writeInput 的两步写入（msg→400ms→\r）自身不得交错乱序。（Task 7 接线，单一入口保证）
6. **会话结束**：claude 退出 → 手机收 `{t:"exit"}`、列表消失、ring 随 terms 条目释放不泄漏。（Task 5 测试 + Task 7 接线）

## File Structure

| 文件 | 职责 | 动作 |
|---|---|---|
| `src/remote-ring.js` | PTY 字节环形缓冲（append/replay/length），纯模块 | Create |
| `src/remote-util.js` | 纯helper：lastSnippet / pickLanIp / allocTermId / pairUrl | Create |
| `src/remote-qr.js` | qrSvg(text)：配对二维码 SVG 字符串，纯模块 | Create |
| `src/remote-server.js` | sidecar 工厂：HTTP REST + 鉴权 + 静态直出 + WS 流；无 Electron | Create |
| `src/remote-pwa/index.html` | PWA 壳：vendor 资产、meta、视图容器 | Create |
| `src/remote-pwa/app.js` | PWA 逻辑：token、三视图、WS 客户端（重连/回放）、xterm | Create |
| `src/remote-pwa/style.css` | PWA 样式（手机优先深色，对照视觉稿） | Create |
| `src/remote-pwa/manifest.webmanifest` | PWA manifest（standalone） | Create |
| `src/main.js` | 接线：config 键、terms 加 cwd/ring、onData/onExit 钩子、ensureRemote 生命周期、injectWhenReady、IPC×4 | Modify |
| `src/preload.js` | remote 四通道白名单 | Modify |
| `src/renderer/app.js` | 设置区"手机远程"field：开关 + 二维码 + URL 复制 + 重新生成 | Modify |
| `tests/remote-ring.test.js` `tests/remote-util.test.js` `tests/remote-qr.test.js` `tests/remote-server.test.js` `tests/remote-server-ws.test.js` | 单元测试 | Create |
| `package.json` / `package-lock.json` | +ws +qrcode-generator | Modify |

---

### Task 1: 字节环形缓冲 remote-ring.js

**Files:**
- Create: `src/remote-ring.js`
- Test: `tests/remote-ring.test.js`
- 另：本任务第一个 commit 先把已批准的设计文档入库（它目前未跟踪）

**Interfaces:**
- Consumes: 无
- Produces: `createRing(cap?: number) -> { append(s: string): void, replay(): string, length(): number }`；cap 默认 `524288`（字符数）。Task 7 用它挂到 terms 条目。

- [ ] **Step 1: 提交设计文档**

```bash
git add -- "docs/superpowers/specs/2026-12-25-cli-desk-remote-design.md"
git commit -m "docs(远程): 手机远控设计文档（已批）" -- "docs/superpowers/specs/2026-12-25-cli-desk-remote-design.md"
git push origin main
```

- [ ] **Step 2: Write the failing test**

`tests/remote-ring.test.js`（node:test + node:assert/strict）：

```js
test('append 后 replay 按序取回', () => {
  const r = createRing();
  r.append('ab'); r.append('cd');
  assert.equal(r.replay(), 'abcd');
});
test('超上限时丢最旧、保最新', () => {
  const r = createRing(4);
  r.append('ab'); r.append('cd'); r.append('ef');
  assert.equal(r.replay(), 'cdef');   // 整 chunk 粒度丢弃：'cd' 起保留
  assert.ok(r.length() <= 4 + 2);      // 丢弃按 chunk 边界，至多超一个 chunk
});
test('空 ring replay 为空串', () => {
  assert.equal(createRing().replay(), '');
});
test('length 反映保留量', () => {
  const r = createRing(10);
  r.append('12345'); r.append('67890');
  assert.equal(r.length(), 10);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test tests/remote-ring.test.js`
Expected: FAIL — `Cannot find module '../src/remote-ring'`

- [ ] **Step 4: Implement `src/remote-ring.js`**

签名 `function createRing(cap = 524288)`。实现：内部 `chunks = []` + `total = 0`；`append(s)` push 并累加，`while (total > cap) total -= chunks.shift().length`（整 chunk 粒度，注释说明：边界可能多丢/少丢至多一个 chunk，回放语义可接受）；`replay()` = `chunks.join('')`；`length()` = total。`module.exports = { createRing }`。

- [ ] **Step 5: Run test to verify it passes**

Run: `node --test tests/remote-ring.test.js`
Expected: PASS（4 tests）

- [ ] **Step 6: Run full suite**

Run: `node --test tests/`
Expected: 109 pass / 0 fail（基线 105 + 4）

- [ ] **Step 7: Commit**

```bash
git add src/remote-ring.js tests/remote-ring.test.js
git commit -m "feat(远程): PTY 字节环形缓冲 remote-ring（回放数据源）"
git push origin main
```

---

### Task 2: 纯 helper 模块 remote-util.js

**Files:**
- Create: `src/remote-util.js`
- Test: `tests/remote-util.test.js`

**Interfaces:**
- Consumes: 无（os 模块除外）
- Produces（Task 6/7 使用）：
  - `lastSnippet(s: string, max?: number) -> string`（max 默认 120）
  - `pickLanIp() -> string | null`
  - `allocTermId(existing: Iterable<string>) -> string`
  - `pairUrl(host: string, port: number, token: string) -> string`

- [ ] **Step 1: Write the failing test**

```js
test('lastSnippet 去 ANSI、取最后非空行、截断', () => {
  assert.equal(lastSnippet('\x1b[32mok\x1b[0m\r\nfoo \r\n  \r\n'), 'foo');
  assert.equal(lastSnippet('abcdefghij', 3), 'abc');
  assert.equal(lastSnippet(''), '');
});
test('pickLanIp 跳过 internal 与 IPv6', () => {
  // 不断言具体 IP（机器相关），只断言形态
  const ip = pickLanIp();
  assert.ok(ip === null || /^\d+\.\d+\.\d+\.\d+$/.test(ip));
});
test('allocTermId 取第一个空闲 r<N>', () => {
  assert.equal(allocTermId([]), 'r1');
  assert.equal(allocTermId(['r1', 't2']), 'r2');
  assert.equal(allocTermId(['r1', 'r2', 'r3']), 'r4');
});
test('pairUrl 拼出带 fragment token 的局域网地址', () => {
  assert.equal(pairUrl('192.168.1.5', 38231, 'abc'), 'http://192.168.1.5:38231/#k=abc');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/remote-util.test.js`
Expected: FAIL — `Cannot find module '../src/remote-util'`

- [ ] **Step 3: Implement `src/remote-util.js`**

- `lastSnippet`：先去 OSC（`/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g`）再 CSI（`/\x1b\[[0-9;?]*[ -\/]*[@-~]/g`），按 `/\r\n|\r|\n/` 分行，取最后一条非空（trim 后）行，`slice(0, max)`。
- `pickLanIp`：`os.networkInterfaces()` 遍历，取第一个 `family === 'IPv4' && !internal` 的 address；无则 null。
- `allocTermId`：`existing` 中匹配 `/^r(\d+)$/` 取数字集合，从 1 起找第一个不在集合里的，返回 `'r' + n`。
- `pairUrl`：模板串 `` `http://${host}:${port}/#k=${encodeURIComponent(token)}` ``。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/remote-util.test.js`
Expected: PASS（4 tests）

- [ ] **Step 5: Run full suite**

Run: `node --test tests/`
Expected: 113 pass / 0 fail

- [ ] **Step 6: Commit**

```bash
git add src/remote-util.js tests/remote-util.test.js
git commit -m "feat(远程): 纯 helper（snippet/局域网 IP/termId 分配/配对 URL）"
git push origin main
```

---

### Task 3: 二维码模块 remote-qr.js

**Files:**
- Create: `src/remote-qr.js`
- Test: `tests/remote-qr.test.js`
- 依赖：`npm install qrcode-generator`（MIT、零依赖、无安装脚本）

**Interfaces:**
- Consumes: `qrcode-generator` 包（API：`qrcode(0,'M')` → `addData(str)` → `make()` → `getModuleCount()` / `isDark(r,c)`）
- Produces: `qrSvg(text: string, opts?: { cellSize?: number, margin?: number }) -> string`（cellSize 默认 4，margin 默认 4）。Task 7 的 `remote:pair-info` IPC 用它产 SVG。

- [ ] **Step 1: 安装依赖**

```bash
npm install qrcode-generator
```
Expected: package.json dependencies 出现 `"qrcode-generator"`。若 npm 网络失败：走本机代理（端口以 Clash Verge 为准）重试。

- [ ] **Step 2: Write the failing test**

```js
test('空文本抛错', () => {
  assert.throws(() => qrSvg(''), /empty text/);
});
test('SVG 矩形数 = 暗模块数（自校验）', () => {
  const svg = qrSvg('http://1.2.3.4:38231/#k=xyz');
  const qr = qrcode(0, 'M'); qr.addData('http://1.2.3.4:38231/#k=xyz'); qr.make();
  let dark = 0;
  for (let r = 0; r < qr.getModuleCount(); r++)
    for (let c = 0; c < qr.getModuleCount(); c++) if (qr.isDark(r, c)) dark++;
  const rects = (svg.match(/<rect /g) || []).length;
  assert.equal(rects, dark);
  assert.ok(svg.startsWith('<svg'));
});
test('同输入输出确定', () => {
  assert.equal(qrSvg('abc'), qrSvg('abc'));
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test tests/remote-qr.test.js`
Expected: FAIL — `Cannot find module '../src/remote-qr'`

- [ ] **Step 4: Implement `src/remote-qr.js`**

`qrSvg(text, { cellSize = 4, margin = 4 } = {})`：text 空/非字符串 → `throw new Error('qrSvg: empty text')`；`const qr = qrcode(0, 'M'); qr.addData(text); qr.make();`；手拼 SVG（**不用** createSvgTag，避免版本 API 差异）：`n = qr.getModuleCount()`，`size = (n + margin * 2) * cellSize`，`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="100%" height="100%" fill="#fff"/>` + 每个暗模块 `<rect x="${(c+margin)*cellSize}" y="${(r+margin)*cellSize}" width="${cellSize}" height="${cellSize}"/>` + `</svg>`。

- [ ] **Step 5: Run test to verify it passes**

Run: `node --test tests/remote-qr.test.js`
Expected: PASS（3 tests）

- [ ] **Step 6: Run full suite**

Run: `node --test tests/`
Expected: 116 pass / 0 fail

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json src/remote-qr.js tests/remote-qr.test.js
git commit -m "feat(远程): 配对二维码 SVG 模块（qrcode-generator，MIT）"
git push origin main
```

---

### Task 4: sidecar HTTP 层 remote-server.js

**Files:**
- Create: `src/remote-server.js`（本任务只做 HTTP+REST+鉴权；WS 在 Task 5 加）
- Test: `tests/remote-server.test.js`

**Interfaces:**
- Consumes: 无（ctx 全部注入）
- Produces（Task 5/7 依赖，签名钉死）：

```js
createRemoteServer({ host, port, getToken, ctx, log }) -> {
  start(): Promise<string>,          // 绑定并 resolve 完整 url（http://host:port/）；绑定失败 reject
  stop(): Promise<void>,
  broadcast(termId, data),           // Task 5 实现
  closeSession(termId, exitCode),    // Task 5 实现
  kickAll(),                         // Task 5 实现
}
// ctx = {
//   listSessions() -> [{termId, cwd, lastOut, snippet}],
//   listProjects() -> [{cwd}],
//   createSession(cwd, prompt?) -> {termId} | Promise<{termId}>,
//   replay(termId) -> string,
//   writeInput(termId, data) -> void,
//   hasSession(termId) -> boolean,
// }
```

REST 契约（钉死）：
- 所有 `/api/*` 要 `Authorization: Bearer <getToken()>`；不符 → `401 {"error":"unauthorized"}`
- `GET /api/sessions` → `{"sessions":[…]}`（ctx.listSessions 原样）
- `GET /api/projects` → `{"projects":[…]}`
- `POST /api/sessions` body `{"cwd":string,"prompt":string?}` → `{"termId":…}`；cwd 缺失/非字符串 → `400 {"error":"cwd required"}`；createSession 抛错 → `500 {"error":msg}`
- `GET /api/scrollback/:termId` → `{"data":…}`；`!ctx.hasSession(termId)` → `404 {"error":"unknown session"}`
- 其余 `/api/*` → `404 {"error":"not found"}`
- POST body 上限 64KB，超限 `413`；JSON 坏 → `400`

- [ ] **Step 1: Write the failing test**

`tests/remote-server.test.js`（node:test；Node 26 自带 fetch；`port: 0` 取临时端口；每测试 finally 里 `srv.stop()`）：

```js
function fakeCtx(over = {}) {
  return {
    listSessions: () => [{ termId: 'r1', cwd: 'E:\\x', lastOut: 1, snippet: 'hi' }],
    listProjects: () => [{ cwd: 'E:\\x' }],
    createSession: async (cwd, prompt) => ({ termId: 'r2', _seen: [cwd, prompt] }),
    replay: () => 'abc',
    writeInput: () => {},
    hasSession: t => t === 'r1',
    ...over,
  };
}
async function withServer(ctx, fn, port = 0) {
  const srv = createRemoteServer({ host: '127.0.0.1', port, getToken: () => 'tok', ctx });
  const url = await srv.start();
  try { return await fn(url, srv); } finally { await srv.stop(); }
}
const H = { Authorization: 'Bearer tok' };
```

测试用例（每个一断言族）：
```js
test('无 token → 401 unauthorized', …fetch(`${url}/api/sessions`)…status 401, body.error==='unauthorized')
test('带 Bearer → sessions 数组', …status 200, sessions[0].termId==='r1')
test('projects → projects 数组', …)
test('POST sessions 带 cwd+prompt → termId 且 createSession 收到两参', …)
test('POST sessions 缺 cwd → 400', …)
test('POST sessions 抛错 → 500 带 error', …ctx.createSession 换成 throw…)
test('scrollback r1 → data:"abc"；r9 → 404', …)
test('未知 /api/x → 404', …)
test('绑定失败不崩：stop 后再 start 可用', …)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/remote-server.test.js`
Expected: FAIL — `Cannot find module '../src/remote-server'`

- [ ] **Step 3: Implement `src/remote-server.js`（HTTP 部分）**

`node:http` server；`start()` 包 `server.listen(port, host)` 为 Promise（listen 回调 resolve `http://${host}:${port}/`；'error' 事件 reject）；路由按上面契约表；JSON 回复助手 `send(res, code, obj)`；POST 收集 chunk 超 64KB 即 413 断连。`broadcast/closeSession/kickAll` 本任务先留 no-op 占位（Task 5 实装），保证返回对象形状完整。`log` 默认 `()=>{}`。

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tests/remote-server.test.js`
Expected: PASS（9 tests）

- [ ] **Step 5: Run full suite**

Run: `node --test tests/`
Expected: 125 pass / 0 fail

- [ ] **Step 6: Commit**

```bash
git add src/remote-server.js tests/remote-server.test.js
git commit -m "feat(远程): sidecar HTTP 层（REST + Bearer 鉴权）"
git push origin main
```

---

### Task 5: sidecar WS 层（实时流 + 回放 + 回注）

**Files:**
- Modify: `src/remote-server.js`（把 no-op 占位换成实装 + upgrade 处理）
- Test: `tests/remote-server-ws.test.js`
- 依赖：`npm install ws`（MIT、无安装脚本）

**Interfaces:**
- Consumes: Task 4 的 `createRemoteServer` 骨架与 ctx 契约
- Produces（Task 6/7 依赖）：
  - `broadcast(termId, data: string)`：向该 termId 的全部 WS 客户端发**二进制帧**（`ws.send(Buffer.from(data,'utf8'))`）；无客户端则无操作
  - `closeSession(termId, exitCode)`：向该 termId 客户端发文本帧 `{"t":"exit","code":<exitCode>}` 后 `ws.close(1000)`
  - `kickAll(reason?)`：所有客户端收文本帧 `{"t":"kicked","reason":…}` 后 `ws.close(4001)`
  - WS 协议（钉死）：升级路径 `/ws`，query `termId` + `k`。`k !== getToken()` → HTTP 401 不升级；`!ctx.hasSession(termId)` → HTTP 404 不升级。连接建立后：先**一帧二进制**发 `ctx.replay(termId)`，再**一帧文本** `{"t":"ready"}`，之后广播的实时帧。客户端→服务端只认文本 JSON `{"t":"input","data":string}` → `ctx.writeInput(termId, data)`；其他 t 忽略；非 JSON 忽略。

- [ ] **Step 1: 安装依赖**

```bash
npm install ws
```
Expected: package.json dependencies 出现 `"ws"`。

- [ ] **Step 2: Write the failing test**

`tests/remote-server-ws.test.js`（用 `ws` 包的 WebSocket 客户端；fake ctx 里 `writeInput` 记到数组、`replay` 返回已知串）：

```js
test('k 不对 → 升级被拒 401', …new WebSocket(`${wsBase}/ws?termId=r1&k=bad`) → error/ close code 非 1000…)
test('termId 未知 → 404', …)
test('连接即收：二进制回放帧 → {"t":"ready"} 文本帧', …收集前两条消息断言…)
test('broadcast 在 ready 之后按序到达', …srv.broadcast('r1','X'); srv.broadcast('r1','Y'); 客户端收 Buffer X、Y…)
test('input 帧 → ctx.writeInput(termId, data)', …客户端发 {"t":"input","data":"hi"} → 数组见 ['r1','hi']…)
test('closeSession → 收 {"t":"exit","code":3} 后关闭', …)
test('kickAll → 收 {"t":"kicked"} 后 close code 4001', …)
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test tests/remote-server-ws.test.js`
Expected: FAIL（升级被 no-op 忽略 / 断言不成立）

- [ ] **Step 4: Implement WS 层**

`const { WebSocketServer } = require('ws')`；`new WebSocketServer({ noServer: true })`；`server.on('upgrade', …)`：解析 URL query，按契约校验 k/termId（不过 → `res.writeHead(401|404); res.end()`），过 → `wss.handleUpgrade`。每连接维护 `subs: Map<termId, Set<ws>>`；open 时 `sendReplay`（replay 非空才发帧）+ ready；`close` 事件清订阅（防泄漏）。`broadcast/closeSession/kickAll` 按 Produces 契约实装，替换 no-op。ws 'error' 一律吞掉记 log。

- [ ] **Step 5: Run test to verify it passes**

Run: `node --test tests/remote-server-ws.test.js`
Expected: PASS（7 tests）

- [ ] **Step 6: Run full suite**

Run: `node --test tests/`
Expected: 132 pass / 0 fail

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json src/remote-server.js tests/remote-server-ws.test.js
git commit -m "feat(远程): sidecar WS 层（回放→ready→实时流 + 回注转发）"
git push origin main
```

---

### Task 6: PWA 前端 + 静态直出路由

**Files:**
- Create: `src/remote-pwa/index.html`、`src/remote-pwa/app.js`、`src/remote-pwa/style.css`、`src/remote-pwa/manifest.webmanifest`
- Modify: `src/remote-server.js`（静态路由）
- Test: `tests/remote-static.test.js`

**Interfaces:**
- Consumes: Task 4/5 的 server（REST + WS 契约）、node_modules 里已有资产（路径已核实存在：`@xterm/xterm/lib/xterm.js`、`@xterm/xterm/css/xterm.css`、`@xterm/addon-fit/lib/addon-fit.js`）
- Produces: Task 9 验收用手机浏览器/PWA 访问的完整前端；`GET /` 起

静态路由契约（钉死；固定映射表，无用户输入拼路径，天然免穿越）：
- `GET /` → `src/remote-pwa/index.html`（`text/html; charset=utf-8`）
- `/app.js` `/style.css` `/manifest.webmanifest` → 同目录（`text/javascript` / `text/css` / `application/manifest+json`）
- `/vendor/xterm/xterm.js` → `node_modules/@xterm/xterm/lib/xterm.js`（UMD，全局 `Terminal`）
- `/vendor/xterm/xterm.css` → `node_modules/@xterm/xterm/css/xterm.css`
- `/vendor/xterm/addon-fit.js` → `node_modules/@xterm/addon-fit/lib/addon-fit.js`（UMD，全局 `FitAddon.FitAddon`）
- 静态路由**不需要** token；其余一律走 Task 4 的 404

- [ ] **Step 1: Write the failing test**

`tests/remote-static.test.js`（复用 Task 4 的 withServer 模式，fake ctx 随意）：

```js
test('GET / → 200 text/html 且含 <div id="app">', …)
test('app.js/style.css/manifest 均 200 且 content-type 正确', …)
test('vendor 三资产 200（xterm.js/css/addon-fit.js）', …)
test('/../src/main.js 与 /nope → 404', …)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/remote-static.test.js`
Expected: FAIL（404：路由未实现/文件不存在）

- [ ] **Step 3: 实现静态路由（remote-server.js）**

在 `/api/*` 分发之前查固定映射表（`Map<路径, {file, type}>`，file 用 `path.join(__dirname, …)` 预拼）；命中 → 读文件回 200（fs.readFile，失败 500）；未命中继续原分发。

- [ ] **Step 4: 写 PWA 四件套**

行为规格（实现者按此写，视觉对照 `E:\Workstation\99-temp\remote-phone-mockup.html`）：

`index.html`：`<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`、`apple-mobile-web-app-capable=yes`、`theme-color=#0b0f14`；引 `/vendor/xterm/xterm.css`、`/style.css`、`/manifest.webmanifest`；脚本按序 `/vendor/xterm/xterm.js`、`/vendor/xterm/addon-fit.js`、`/app.js`（defer）；`<div id="app">` 容器。

`app.js`（原生 JS，无框架）：
- **token**：localStorage 键 `cliDeskRemoteToken`；启动时若 `location.hash` 含 `#k=` → 存入并 `history.replaceState` 清 hash；无 token → 直接显示"未配对"视图（提示回电脑端扫码）。
- **api(path, init)**：`fetch` + `Authorization: Bearer <token>`；401 → 切"配对失效"视图（含"重试"按钮重走 token 流程）。
- **视图**（section 切换）：①列表 ②详情 ③新建 ④未配对/失效。
- **列表**：`GET /api/sessions` → 卡片：活跃点（`Date.now()-lastOut < 5000` → 绿）、`termId` + cwd basename（全路径小字）、snippet、相对时间；顶部刷新按钮；点卡片 → 详情。
- **详情**：头部（termId + cwd + 状态徽标）+ xterm 容器 + 输入条（input + 发送按钮；键盘 Enter = 发送）。xterm：`new Terminal({fontSize:13, theme:{background:'#0c1017',…}, convertEol:false})` + FitAddon，open 后 `fit()`，window resize 防抖 200ms 再 fit。
- **WS 客户端**：`ws://${location.host}/ws?termId=<id>&k=<token>`；**每次 open 先 `terminal.clear()`**（回放会重发历史，防重复）；onmessage：二进制 → `terminal.write(new TextDecoder().decode(e.data))`；文本 JSON：`ready` → 徽标"已连接"、`exit` → 徽标"已结束"+禁用输入、`kicked` → 列表页+提示 token 已重新生成；close/error → 状态"重连中"，退避 1s/2s/4s/8s 封顶自动重连（重连成功即再回放，环形缓冲补洞）。
- **发送**：仅 WS open 时可发；`ws.send(JSON.stringify({t:'input', data: msg}))`，发后清空输入框（\r 由服务端两步写入负责，前端不发回车）。
- **新建**：`GET /api/projects` → 行（basename + 路径），点选高亮；prompt textarea；"创建并发送" → `POST /api/sessions {cwd, prompt}` → 成功即跳详情（新 termId）；失败内联显示 error。
- **manifest.webmanifest**：`{"name":"cli-desk 远程","short_name":"cli-desk","display":"standalone","start_url":"/","background_color":"#0b0f14","theme_color":"#0b0f14"}`（图标二期再加，iOS 添加到主屏幕可用截图兜底）。

- [ ] **Step 5: Run test to verify it passes**

Run: `node --test tests/remote-static.test.js`
Expected: PASS（4 tests）

- [ ] **Step 6: Run full suite + 手动浏览器验证**

Run: `node --test tests/`
Expected: 136 pass / 0 fail

手动（桌面浏览器代替手机先过一遍）：临时起一个 server（node -e 脚本，fake ctx + 一个 `cmd /c echo` 的真 pty 可选），打开 `http://127.0.0.1:<port>/#k=<token>`：列表渲染 → 进详情看到 xterm 与回放 → 发送输入 → 新建视图项目列表 → 未配对路径（去掉 token 打开）。记录结果到 ledger。

- [ ] **Step 7: Commit**

```bash
git add src/remote-server.js src/remote-pwa tests/remote-static.test.js
git commit -m "feat(远程): PWA 前端与静态直出（xterm.js vendor 路由）"
git push origin main
```

---

### Task 7: main.js 接线（生命周期 + PTY 钩子 + IPC）

**Files:**
- Modify: `src/main.js`

**Interfaces:**
- Consumes: Task 1 `createRing`、Task 2 四 helper、Task 3 `qrSvg`、Task 4/5 `createRemoteServer`（含 ctx 契约）
- Produces: preload/renderer 可调的 IPC：`remote:state` → `{enabled, url|null}`；`remote:set-enabled(on)` → 同 state；`remote:pair-info` → `{url, qrSvg, token}`（未启用则先启用）；`remote:regenerate-token` → 同 pair-info。Task 8 消费。

本任务无单元测试（Electron 主进程，house 惯例不测 main.js）；验证 = 全量套件零回归 + Task 9 手动验收。所有接线点行号以当前 main.js 为准（336fbea 后）：

- [ ] **Step 1: config 键**

`DEFAULT_CONFIG`（L22-44）末尾追加：
```js
remoteEnabled: false,   // 手机远程 sidecar 开关
remoteToken: '',        // 配对 token（生成一次持久化，跨重启稳定）
remotePort: 38231,      // sidecar 默认端口
```

- [ ] **Step 2: terms 挂 cwd + ring，onData/onExit 加钩子**

- L268 `const t = { proc, buf: '', timer: null, lastOut: 0, recent: '', rzAt: 0 };` → 追加 `cwd: dir, ring: createRing()`
- `proc.onData`（L276）内、`t.lastOut = Date.now();` 之后加：
  ```js
  t.ring.append(data);
  remoteServer && remoteServer.broadcast(termId, data);
  ```
- `proc.onExit`（L302）内、`terms.delete(termId)` 之前加：
  ```js
  remoteServer && remoteServer.closeSession(termId, exitCode);
  ```
- 注意 `scheduleAutoContinue`（L321）**保持原样不动**——它的哨兵逻辑已生产验证，不与新 `injectWhenReady` 去重（计划决定：避免碰已验证行为；重复是刻意的，加注释互指）。

- [ ] **Step 3: 远程 section（放在 pty:kill 处理器 L390 之后、"后台服务"L392 之前）**

```js
// ---------- 手机远程（sidecar） ----------
const { createRing } = require('./remote-ring');            // 若 Step 2 未 require 则此处补
const { createRemoteServer } = require('./remote-server');
const { qrSvg } = require('./remote-qr');
const { lastSnippet, pickLanIp, allocTermId, pairUrl } = require('./remote-util');
let remoteServer = null;
let remoteStarting = null;   // start() promise，pair-info 等待用
let remoteUrl = null;        // start 成功后的 url（http://host:port/）
let remoteHost = null;       // 绑定的局域网 IP

function remoteLog(m) { console.log('[remote] ' + m); }

function buildRemoteCtx() {
  return {
    listSessions: () => [...terms].map(([termId, t]) => ({
      termId, cwd: t.cwd || '', lastOut: t.lastOut || 0, snippet: lastSnippet(t.recent || ''),
    })),
    listProjects: () => {
      const seen = new Set(), out = [];
      for (const s of scanner.scan()) { const k = scanner.normCwd(s.cwd); if (!seen.has(k)) { seen.add(k); out.push({ cwd: s.cwd }); } }
      for (const p of config.extraProjects || []) { const k = scanner.normCwd(p); if (!seen.has(k)) { seen.add(k); out.push({ cwd: p }); } }
      return out;
    },
    createSession: (cwd, prompt) => {
      const termId = allocTermId(terms.keys());
      const sessionId = crypto.randomUUID();
      spawnClaude({ termId, cwd, args: ['--session-id', sessionId], cols: 80, rows: 24 });
      if (prompt) injectWhenReady(terms.get(termId), prompt);
      return { termId };
    },
    replay: termId => (terms.get(termId) && terms.get(termId).ring.replay()) || '',
    writeInput: (termId, data) => {
      const t = terms.get(termId);
      if (!t) return;
      // 两步写入红线：msg 与 \r 分 chunk，隔 400ms（main.js:333 教训）
      try { t.proc.write(data); } catch (e) { remoteLog('write err: ' + e.message); return; }
      setTimeout(() => { try { t.proc.write('\r'); } catch (e) { remoteLog('CR err: ' + e.message); } }, 400);
    },
    hasSession: termId => terms.has(termId),
  };
}

// TUI 就绪后注入（哨兵模式复制自 scheduleAutoContinue L321-357 的核心，去掉重启 marker 轮询；
// 两处刻意并存，改一处想另一处）
const INJECT_SENTINEL = 'shift+tab';
function injectWhenReady(t, msg) {
  if (!t) return;
  let fired = false;
  const fire = how => {
    if (fired) return; fired = true;
    remoteLog('inject fire(' + how + ') pid=' + (t.proc && t.proc.pid));
    try { t.proc.write(msg); } catch (e) { remoteLog('write err: ' + e.message); return; }
    setTimeout(() => { try { t.proc.write('\r'); } catch (e) { remoteLog('CR err: ' + e.message); } }, 400);
  };
  if ((t.recent || '').includes(INJECT_SENTINEL)) { fire('sentinel-early'); return; }
  let tail = '';
  t.proc.onData(data => {
    if (fired) return;
    tail = (tail + data).slice(-400);
    if (tail.includes(INJECT_SENTINEL)) fire('sentinel');
  });
  setTimeout(() => fire('fallback'), 20000);
}

function ensureRemote() {
  if (remoteServer || remoteStarting) return remoteStarting;
  if (!config.remoteEnabled) return null;
  const ip = pickLanIp();
  if (!ip) { remoteLog('无局域网 IPv4，远程不启动'); return null; }
  if (!config.remoteToken) { config.remoteToken = crypto.randomBytes(24).toString('base64url'); saveConfig(); }
  const srv = createRemoteServer({
    host: ip, port: config.remotePort,
    getToken: () => config.remoteToken,
    ctx: buildRemoteCtx(), log: remoteLog,
  });
  remoteStarting = srv.start()
    .then(url => { remoteServer = srv; remoteUrl = url; remoteHost = ip; remoteStarting = null; remoteLog('listening ' + url); return url; })
    .catch(e => { remoteStarting = null; remoteLog('启动失败(端口占用?): ' + ((e && e.message) || e)); return null; });
  return remoteStarting;
}
function teardownRemote() {
  const srv = remoteServer;
  remoteServer = null; remoteStarting = null; remoteUrl = null; remoteHost = null;
  if (srv) srv.stop().catch(() => { });
}
function remotePairInfo() {
  if (!config.remoteEnabled) { config.remoteEnabled = true; saveConfig(); }
  // Promise.resolve 包一层：ensureRemote 在"已启动/不可启动"时返回 null
  return Promise.resolve(ensureRemote()).then(() => {
    const full = remoteUrl ? pairUrl(remoteHost, config.remotePort, config.remoteToken) : null;
    return { enabled: !!config.remoteEnabled, url: full, qrSvg: full ? qrSvg(full) : '', token: config.remoteToken };
  });
}

ipcMain.handle('remote:state', () => ({ enabled: !!config.remoteEnabled, url: remoteUrl }));
ipcMain.handle('remote:set-enabled', (_e, on) => {
  if (on) { config.remoteEnabled = true; saveConfig(); return ensureRemote().then(() => ({ enabled: true })); }
  config.remoteEnabled = false; saveConfig(); teardownRemote(); return { enabled: false };
});
ipcMain.handle('remote:pair-info', () => remotePairInfo());
ipcMain.handle('remote:regenerate-token', () => {
  config.remoteToken = crypto.randomBytes(24).toString('base64url'); saveConfig();
  if (remoteServer) remoteServer.kickAll('token 已重新生成');
  return remotePairInfo();
});
```

状态一律存闭包变量（`remoteServer/remoteStarting/remoteUrl/remoteHost`），server 对象本身不必暴露 url；`remotePairInfo` 必须用 `Promise.resolve(ensureRemote())` 包一层（已启动/不可启动时 ensureRemote 返回 null）。若实施中发现与现状冲突，做满足 spec 的最小调整并记 ledger。

- [ ] **Step 4: whenReady 自启**

L1234 `app.whenReady().then(() => {` 回调内追加一行：
```js
if (config.remoteEnabled) ensureRemote();
```
（不依赖窗口；关窗进托盘后 sidecar 存活——手机继续可用，符合"看进度"语义。）不加 will-quit 停止钩子（进程退出即断，ql-bridge 同例；手机侧表现为重连失败提示，可接受）。

- [ ] **Step 5: 全量套件零回归**

Run: `node --test tests/`
Expected: 136 pass / 0 fail（本任务不加测试；main.js 不进 node 测试）

- [ ] **Step 6: Commit**

```bash
git add src/main.js
git commit -m "feat(远程): main 进程接线（config/PTY 钩子/sidecar 生命周期/IPC）"
git push origin main
```

---

### Task 8: preload + 设置面板配对 UI

**Files:**
- Modify: `src/preload.js`
- Modify: `src/renderer/app.js`（设置区，"网页链接打开方式"field 之后，L1120 附近）
- Modify: `src/renderer/style.css`（如需小样式）

**Interfaces:**
- Consumes: Task 7 的 IPC `remote:state / remote:set-enabled / remote:pair-info / remote:regenerate-token`
- Produces: 用户可见的配对入口（Task 9 验收用）

- [ ] **Step 1: preload 加四通道**

`src/preload.js`（clash 段附近，L56-60 一带）追加：
```js
remoteState: () => ipcRenderer.invoke('remote:state'),
remoteSetEnabled: on => ipcRenderer.invoke('remote:set-enabled', on),
remotePairInfo: () => ipcRenderer.invoke('remote:pair-info'),
remoteRegenerate: () => ipcRenderer.invoke('remote:regenerate'),
```

- [ ] **Step 2: 设置区加"手机远程"field**

在 app.js 设置 HTML（L1116-1120 `s-link` field 之后）加一个 `.field`：
- 行1：`<div class="field-label">手机远程（局域网）</div>` + 开关 checkbox `#s-remote`（样式沿用现有设置开关）
- 行2（启用时显示，`#s-remote-panel`）：`<img id="s-remote-qr" width="180" height="180">` + `<div id="s-remote-url">`（URL 文本 + "复制"按钮走 `api.writeClipboard`）+ "重新生成 token"按钮 `#s-remote-regen`
- 行3 hint：`手机同局域网扫码即用；重启 cli-desk 不用重扫。`

行为：
- 设置面板打开时 `api.remoteState()` 同步 checkbox；
- checkbox 变更 → `api.remoteSetEnabled(checked)`；开 → `api.remotePairInfo()` → QR 图 `src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(info.qrSvg)`、URL 文本、面板显示；关 → 面板隐藏；
- "重新生成" → `api.remoteRegenerate()` → 同上刷新（手机会被踢，需重扫——hint 里写明）；
- `remotePairInfo` 失败/url 为 null（无 LAN IP/绑定失败）→ 面板显示错误文本，不留白。

- [ ] **Step 3: 全量套件零回归**

Run: `node --test tests/`
Expected: 136 pass / 0 fail

- [ ] **Step 4: Commit**

```bash
git add src/preload.js src/renderer/app.js src/renderer/style.css
git commit -m "feat(远程): 设置面板配对 UI（开关 + 二维码 + 重新生成）"
git push origin main
```

---

### Task 9: 端到端验收（用户参与，手动）

**Files:** 无代码改动（发现问题则回到对应任务 TDD 修复）

- [ ] **Step 1: 回归**

Run: `node --test tests/` → Expected: 全绿（136+）
Run: `npx electron scripts/ql-view-smoke.js`、`ql-snapshot-smoke.js`、`ql-ops-smoke.js`、`ql-ctl-smoke.js`、`ql-task-smoke.js` → Expected: 5 个 smoke 全 PASS（既有功能零回归）

- [ ] **Step 2: 用户重启 cli-desk**

提示用户走 `E:\Workstation\05-scripts\cli-desk-restart-detached.ps1`（红线：不代跑、仅用户触发）。首次绑定端口若弹 Windows 防火墙提示 → 允许（专用网络）。

- [ ] **Step 3: 桌面侧冒烟（会话 shell 可代跑）**

设置 → 手机远程 → 开 → 二维码出现。从 `%APPDATA%\cli-desk\config.json` 读 `remoteToken`，然后：
```bash
curl -s http://<ip>:<port>/api/sessions -H "Authorization: Bearer <token>"   # 期望：{"sessions":[…]}
curl -s -o /dev/null -w "%{http_code}" http://<ip>:<port>/api/sessions       # 期望：401
```

- [ ] **Step 4: 手机验收清单（用户操作，逐项记录）**

1. iPhone 同局域网扫码 → PWA 打开（"添加到主屏幕"后独立窗口体验更佳）
2. 列表显示桌面现有会话（termId/目录/最近输出）
3. 点开一个会话 → 内容与桌面终端一致；桌面敲一段字 → 手机 ~1s 内看到
4. 手机输入一句话发送 → 桌面终端出现该句并提交（两步写入生效）
5. 手机锁屏 30s 解锁 → 自动重连、内容补齐不重复
6. 新建会话：选项目 + 输入 prompt → 创建成功、Claude 开跑、桌面侧边栏稍后能看到该会话（jsonl 落盘）
7. 桌面点"重新生成 token" → 手机被踢并提示重扫
8. 重启 cli-desk（remoteEnabled=true）→ 手机无需重扫码即恢复

- [ ] **Step 5: 收尾**

验收记录进 ledger；有修复走 TDD（先失败测试）；全部通过后本计划完成。