const test = require('node:test');
const assert = require('node:assert');
const { createRemoteServer } = require('../src/remote-server.js');

function fakeCtx(over = {}) {
  return {
    listSessions: () => [{ termId: 'r1', cwd: 'E:\\x', lastOut: 1, snippet: 'hi' }],
    listProjects: () => [{ cwd: 'E:\\x' }],
    createSession: async () => ({ termId: 'r2' }),
    replay: () => 'abc',
    writeInput: () => {},
    hasSession: t => t === 'r1',
    getTranscript: t => (t === 'r1' ? [{ role: 'user', text: 'hi' }] : null),
    ...over,
  };
}

async function withServer(ctx, fn, getToken) {
  const srv = createRemoteServer({ host: '127.0.0.1', port: 0, getToken: getToken || (() => 'tok'), ctx, log: () => {} });
  const url = await srv.start();
  try { return await fn(url, srv); } finally { await srv.stop(); }
}

const H = { Authorization: 'Bearer tok' };
const JSONH = { ...H, 'Content-Type': 'application/json' };

test('无 token → 401 unauthorized', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/sessions');
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'unauthorized');
}));

test('带 Bearer → sessions 数组', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/sessions', { headers: H });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.sessions[0].termId, 'r1');
}));

test('projects → projects 数组', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/projects', { headers: H });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).projects[0].cwd, 'E:\\x');
}));

test('POST sessions 带 cwd+prompt → termId 且 createSession 收到两参', () => {
  let seen;
  return withServer(fakeCtx({ createSession: (cwd, prompt) => { seen = [cwd, prompt]; return { termId: 'r2' }; } }), async url => {
    const res = await fetch(url + 'api/sessions', {
      method: 'POST', headers: JSONH,
      body: JSON.stringify({ cwd: 'E:\\y', prompt: 'go' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).termId, 'r2');
    assert.deepEqual(seen, ['E:\\y', 'go']);
  });
});

test('POST sessions 缺 cwd → 400', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/sessions', { method: 'POST', headers: JSONH, body: '{}' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'cwd required');
}));

test('POST sessions 抛错 → 500 带 error', () => withServer(fakeCtx({ createSession: () => { throw new Error('boom'); } }), async url => {
  const res = await fetch(url + 'api/sessions', { method: 'POST', headers: JSONH, body: '{"cwd":"E:\\\\y"}' });
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'boom');
}));

test('scrollback r1 → data:"abc"；r9 → 404', () => withServer(fakeCtx(), async url => {
  const ok = await fetch(url + 'api/scrollback/r1', { headers: H });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).data, 'abc');
  const nf = await fetch(url + 'api/scrollback/r9', { headers: H });
  assert.equal(nf.status, 404);
}));

// ---------- 恢复会话（验收#4：手机点按历史会话 → 主程序 --resume 拉起/直连） ----------

test('POST resume 无 token → 401', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/resume', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"sessionId":"s1"}',
  });
  assert.equal(res.status, 401);
}));

test('POST resume 带 sessionId → 200 {termId} 且 ctx.resumeSession 收到 sessionId', () => {
  let seen;
  return withServer(fakeCtx({ resumeSession: id => { seen = id; return { termId: 'r3' }; } }), async url => {
    const res = await fetch(url + 'api/resume', { method: 'POST', headers: JSONH, body: '{"sessionId":"abc"}' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).termId, 'r3');
    assert.equal(seen, 'abc');
  });
});

test('POST resume 会话不存在（ctx 返回 null）→ 404', () => withServer(fakeCtx({ resumeSession: () => null }), async url => {
  const res = await fetch(url + 'api/resume', { method: 'POST', headers: JSONH, body: '{"sessionId":"nope"}' });
  assert.equal(res.status, 404);
}));

test('POST resume 缺 sessionId → 400', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/resume', { method: 'POST', headers: JSONH, body: '{}' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'sessionId required');
}));

test('未知 /api/x → 404', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/x', { headers: H });
  assert.equal(res.status, 404);
}));

// ---------- 记录视图转录接口（独立滚动需求：手机「记录」只读会话 jsonl，零发终端） ----------

test('GET /api/transcript 无 token → 401（鉴权仍先行）', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/transcript?termId=r1');
  assert.equal(res.status, 401);
}));

test('GET /api/transcript 缺 termId → 400', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/transcript', { headers: H });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'termId required');
}));

test('GET /api/transcript?termId=r1 → 200 entries（ctx.getTranscript 直通）', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/transcript?termId=r1', { headers: H });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.entries, [{ role: 'user', text: 'hi' }]);
}));

test('GET /api/transcript 未知会话 → 404 unknown session', () => withServer(fakeCtx(), async url => {
  const res = await fetch(url + 'api/transcript?termId=zz', { headers: H });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'unknown session');
}));

test('端口占用 start 被拒；stop 后再 start 可用', async () => {
  const srv1 = createRemoteServer({ host: '127.0.0.1', port: 0, getToken: () => 't', ctx: fakeCtx(), log: () => {} });
  const url1 = await srv1.start();
  const port = new URL(url1).port;
  const srv2 = createRemoteServer({ host: '127.0.0.1', port: +port, getToken: () => 't', ctx: fakeCtx(), log: () => {} });
  await assert.rejects(() => srv2.start());
  await srv1.stop();
  const url1b = await srv1.start();
  assert.ok(url1b.startsWith('http://'));
  await srv1.stop();
});