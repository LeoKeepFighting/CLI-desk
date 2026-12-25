const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { createRemoteServer } = require('../src/remote-server.js');

function fakeCtx(over = {}) {
  const inputs = [];
  return {
    inputs,
    listSessions: () => [],
    listProjects: () => [],
    createSession: async () => ({ termId: 'r9' }),
    replay: () => 'HISTORY',
    writeInput: (termId, data) => inputs.push([termId, data]),
    hasSession: t => t === 'r1' || t === 'r2',
    ...over,
  };
}

async function withServer(ctx, fn) {
  const srv = createRemoteServer({ host: '127.0.0.1', port: 0, getToken: () => 'tok', ctx, log: () => {} });
  const url = await srv.start();
  try { return await fn(url, srv); } finally { await srv.stop(); }
}

const wsBase = url => url.replace(/^http/, 'ws') + 'ws';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 消息收集器必须在构造时挂（不能等 open 后再挂）：服务端在 handleUpgrade 回调里
// 同步发 replay+ready，101 与小帧在回环上同一 TCP 段到达，open 与 message 同一个
// 宏任务内先后触发，open 之后（微任务）才挂监听会丢消息。PWA 侧同理：onmessage 先于连接。

async function waitMsgs(msgs, n, ms = 2500) {
  const t0 = Date.now();
  while (msgs.length < n) {
    if (Date.now() - t0 > ms) throw new Error(`只收到 ${msgs.length}/${n} 条消息`);
    await sleep(20);
  }
  return msgs;
}

function openOk(base, q) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base + '?' + q);
    const msgs = [];
    // close 也必须构造时接：closeSession/kickAll 的 exit 帧与 close 帧同一批到达，
    // waitMsgs 的 20ms 轮询间隙里 close 已触发，事后再挂 on('close') 会丢（同上）。
    let onclose;
    const closed = new Promise(res => { onclose = res; }); // 关闭码经此 promise 交出
    ws.on('message', (d, isBin) => msgs.push({ bin: isBin, data: isBin ? d.toString('utf8') : String(d) }));
    ws.on('close', code => onclose(code));
    const t = setTimeout(() => { ws.terminate(); reject(new Error('open 超时')); }, 3000);
    ws.on('open', () => { clearTimeout(t); resolve({ ws, msgs, closed }); });
    ws.on('error', e => { clearTimeout(t); reject(e); });
  });
}

// 升级被拒：ws 客户端表现为 error（Unexpected server response: <code>）
function openRejected(base, q) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base + '?' + q);
    const t = setTimeout(() => { ws.terminate(); reject(new Error('timeout: 竟然打开了')); }, 3000);
    ws.on('error', e => { clearTimeout(t); resolve(String((e && e.message) || e)); });
    ws.on('open', () => { clearTimeout(t); ws.terminate(); reject(new Error('升级不应被允许')); });
  });
}


// ---------- 尺寸帧（验收#5：一个 PTY 只有一个尺寸，手机按会话真实列数缩放字号完整显示） ----------

test('WS 连接：ctx 提供 getSessionSize → size 帧先于回放', () => withServer(fakeCtx({ getSessionSize: () => ({ cols: 120, rows: 30 }) }), async url => {
  const { ws, msgs } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 3);
  assert.equal(msgs[0].bin, false);
  assert.deepEqual(JSON.parse(msgs[0].data), { t: 'size', cols: 120, rows: 30 });
  assert.equal(msgs[1].bin, true);
  assert.equal(msgs[1].data, 'HISTORY');
  assert.equal(JSON.parse(msgs[2].data).t, 'ready');
  ws.close();
}));

test('WS 连接：ctx 无 getSessionSize → 无 size 帧（兼容旧行为）', () => withServer(fakeCtx(), async url => {
  const { ws, msgs } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 2);
  assert.equal(msgs[0].bin, true);
  assert.equal(msgs[0].data, 'HISTORY');
  assert.equal(JSON.parse(msgs[1].data).t, 'ready');
  ws.close();
}));

test('WS 连接：getSessionSize 返回 null → 无 size 帧', () => withServer(fakeCtx({ getSessionSize: () => null }), async url => {
  const { ws, msgs } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 2);
  assert.equal(msgs[0].bin, true);
  ws.close();
}));

test('broadcastSize → 只发该 termId 的订阅者', () => withServer(fakeCtx(), async (url, srv) => {
  const a = await openOk(wsBase(url), 'termId=r1&k=tok');
  const b = await openOk(wsBase(url), 'termId=r2&k=tok');
  await waitMsgs(a.msgs, 2);
  await waitMsgs(b.msgs, 2);
  a.msgs.length = 0;
  b.msgs.length = 0;
  srv.broadcastSize('r1', 100, 25);
  await waitMsgs(a.msgs, 1);
  assert.deepEqual(JSON.parse(a.msgs[0].data), { t: 'size', cols: 100, rows: 25 });
  await sleep(120);
  assert.equal(b.msgs.length, 0);
  a.ws.close();
  b.ws.close();
}));

test('WS scroll 消息 → ctx.scrollInput 收到 lines（服务端钳制 ±50，非法忽略）', () => {
  const scrolls = [];
  return withServer(fakeCtx({ scrollInput: (id, lines) => scrolls.push([id, lines]) }), async url => {
  const { ws } = await openOk(wsBase(url), 'termId=r1&k=tok');
  ws.send(JSON.stringify({ t: 'scroll', lines: 5 }));
  ws.send(JSON.stringify({ t: 'scroll', lines: 999 }));
  ws.send(JSON.stringify({ t: 'scroll', lines: -3 }));
  ws.send(JSON.stringify({ t: 'scroll' }));
  ws.send(JSON.stringify({ t: 'scroll', lines: 'x' }));
  await sleep(300);
  assert.deepEqual(scrolls, [['r1', 5], ['r1', 50], ['r1', -3]]);
  ws.close();
  });
});

test('k 不对 → 升级被拒 401', () => withServer(fakeCtx(), async url => {
  const msg = await openRejected(wsBase(url), 'termId=r1&k=bad');
  assert.match(msg, /401/);
}));

test('termId 未知 → 升级被拒 404', () => withServer(fakeCtx(), async url => {
  const msg = await openRejected(wsBase(url), 'termId=r9&k=tok');
  assert.match(msg, /404/);
}));

test('连接即收：二进制回放帧 → {"t":"ready"} 文本帧', () => withServer(fakeCtx(), async url => {
  const { ws, msgs } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 2);
  assert.equal(msgs[0].bin, true);
  assert.equal(msgs[0].data, 'HISTORY');
  assert.equal(msgs[1].bin, false);
  assert.deepEqual(JSON.parse(msgs[1].data), { t: 'ready' });
  ws.close();
}));

test('broadcast 在 ready 之后按序到达（二进制帧）', () => withServer(fakeCtx(), async (url, srv) => {
  const { ws, msgs } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 2); // HISTORY + ready
  srv.broadcast('r1', 'X');
  srv.broadcast('r1', 'Y');
  await waitMsgs(msgs, 4);
  assert.equal(msgs[2].bin, true);
  assert.equal(msgs[2].data, 'X');
  assert.equal(msgs[3].bin, true);
  assert.equal(msgs[3].data, 'Y');
  ws.close();
}));

test('input 帧 → ctx.writeInput(termId, data)', () => {
  const ctx = fakeCtx();
  return withServer(ctx, async url => {
    const { ws } = await openOk(wsBase(url), 'termId=r1&k=tok');
    ws.send(JSON.stringify({ t: 'input', data: 'hi' }));
    await sleep(150);
    assert.deepEqual(ctx.inputs, [['r1', 'hi']]);
    ws.close();
  });
});

test('closeSession → 收 {"t":"exit","code":3} 后关闭', () => withServer(fakeCtx(), async (url, srv) => {
  const { ws, msgs, closed } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 2);
  srv.closeSession('r1', 3);
  await waitMsgs(msgs, 3);
  assert.deepEqual(JSON.parse(msgs[2].data), { t: 'exit', code: 3 });
  const code = await closed;
  assert.equal(code, 1000);
}));

test('kickAll → 收 {"t":"kicked"} 后 close 4001', () => withServer(fakeCtx(), async (url, srv) => {
  const { ws, msgs, closed } = await openOk(wsBase(url), 'termId=r1&k=tok');
  await waitMsgs(msgs, 2);
  srv.kickAll('token 已重新生成');
  await waitMsgs(msgs, 3);
  const m = JSON.parse(msgs[2].data);
  assert.equal(m.t, 'kicked');
  assert.equal(m.reason, 'token 已重新生成');
  const code = await closed;
  assert.equal(code, 4001);
}));