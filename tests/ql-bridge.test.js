'use strict';
// 桥管道服务器 + CLI 单测（计划② Task 1）。管道名带 pid+序号防串扰。
const { test } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'ql-bridge-cli.js');
let pipeSeq = 0;
const testPipe = () => `cli-desk-ql-bridge-test-${process.pid}-${++pipeSeq}`;

// 连管道发一个 HTTP 请求，回解析后的 JSON 响应（照 clash-api.js 客户端写法反转）
function pipeRequest(pipeName, method, apiPath, body, opts = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(`\\\\.\\pipe\\${pipeName}`);
    let buf = '';
    let settled = false;
    const done = (err, val) => {
      if (settled) return; settled = true; clearTimeout(timer);
      try { sock.destroy(); } catch { }
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => done(new Error('pipeRequest timeout')), 5000);
    sock.on('connect', () => {
      const bodyStr = body != null ? JSON.stringify(body) : '';
      const hs = ['Host: localhost', 'Connection: close'];
      if (bodyStr) hs.push('Content-Type: application/json', 'Content-Length: ' + Buffer.byteLength(bodyStr));
      sock.write(`${method} ${apiPath} HTTP/1.1\r\n${hs.join('\r\n')}\r\n\r\n${bodyStr}`);
      if (opts.abortAfterHead) {
        // 只发请求头就断：模拟客户端中途掉线
        sock.write('');
        setTimeout(() => { try { sock.destroy(); } catch { } }, 50);
      }
    });
    sock.on('data', d => { buf += d; });
    sock.on('error', e => done(e));
    sock.on('close', () => {
      if (opts.abortAfterHead) return done(null, null); // 本测试不等响应
      const sep = buf.indexOf('\r\n\r\n');
      if (sep < 0) return done(new Error('bad response: ' + buf.slice(0, 80)));
      try { done(null, JSON.parse(buf.slice(sep + 4))); } catch (e) { done(e); }
    });
  });
}

const { createQlBridgeServer } = require('../src/ql-bridge');

test('ping 往返：POST /api/ping → {ok:true,data:{pong:true}}', async () => {
  const pipeName = testPipe();
  const server = createQlBridgeServer({ pipeName, handler: (req, respond) => respond({ ok: true, data: { pong: true } }) });
  server.start();
  try {
    const r = await pipeRequest(pipeName, 'POST', '/api/ping', {});
    assert.deepStrictEqual(r, { ok: true, data: { pong: true } });
  } finally { server.stop(); }
});

test('未知 cmd → {ok:false,error}', async () => {
  const pipeName = testPipe();
  const server = createQlBridgeServer({
    pipeName,
    handler: (req, respond) => respond(req.cmd === 'ping' ? { ok: true, data: { pong: true } } : { ok: false, error: 'unknown command: ' + req.cmd }),
  });
  server.start();
  try {
    const r = await pipeRequest(pipeName, 'POST', '/api/nope', {});
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /nope/);
  } finally { server.stop(); }
});

test('termId 透传：handler 收到 args 与 termId', async () => {
  const pipeName = testPipe();
  let got = null;
  const server = createQlBridgeServer({
    pipeName,
    handler: (req, respond) => { got = req; respond({ ok: true, data: { pong: true } }); },
  });
  server.start();
  try {
    await pipeRequest(pipeName, 'POST', '/api/ping', { args: { foo: 'bar' }, termId: 'term-42' });
    assert.strictEqual(got.cmd, 'ping');
    assert.deepStrictEqual(got.args, { foo: 'bar' });
    assert.strictEqual(got.termId, 'term-42');
  } finally { server.stop(); }
});

test('请求中途断开连接：服务器不崩，后续 ping 仍正常', async () => {
  const pipeName = testPipe();
  const server = createQlBridgeServer({ pipeName, handler: (req, respond) => respond({ ok: true, data: { pong: true } }) });
  server.start();
  try {
    // 半截请求（只有请求头无 body）即断开
    const sock = net.connect(`\\\\.\\pipe\\${pipeName}`);
    await new Promise(res => {
      sock.on('connect', () => { sock.write('POST /api/ping HTTP/1.1\r\nHost: localhost\r\n'); setTimeout(() => { sock.destroy(); res(); }, 50); });
      sock.on('error', res);
    });
    const r = await pipeRequest(pipeName, 'POST', '/api/ping', {});
    assert.deepStrictEqual(r, { ok: true, data: { pong: true } });
  } finally { server.stop(); }
});

test('CLI: 对测试服务器 ping → stdout JSON、exit 0', async () => {
  const pipeName = testPipe();
  const server = createQlBridgeServer({ pipeName, handler: (req, respond) => respond({ ok: true, data: { pong: true, termId: req.termId || null } }) });
  server.start();
  try {
    const out = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [CLI, 'ping'], { env: { ...process.env, QL_BRIDGE_PIPE: pipeName } });
      let so = '', se = '';
      p.stdout.on('data', d => { so += d; });
      p.stderr.on('data', d => { se += d; });
      p.on('error', reject);
      p.on('close', code => resolve({ code, so, se }));
    });
    assert.strictEqual(out.code, 0);
    assert.match(out.so, /"pong":true/);
  } finally { server.stop(); }
});

test('CLI: 服务器不在 → exit 1 且 stderr 非空', async () => {
  const out = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, 'ping'], { env: { ...process.env, QL_BRIDGE_PIPE: 'cli-desk-ql-bridge-nonexistent-xyz' } });
    let so = '', se = '';
    p.stdout.on('data', d => { so += d; });
    p.stderr.on('data', d => { se += d; });
    p.on('error', reject);
    p.on('close', code => resolve({ code, so, se }));
  });
  assert.strictEqual(out.code, 1);
  assert.notStrictEqual(out.se, '');
});