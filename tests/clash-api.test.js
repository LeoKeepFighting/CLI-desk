'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const clashApi = require('../src/clash-api');

function tmpDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-'));
  for (const f of files) fs.writeFileSync(path.join(dir, f), '');
  return dir;
}

test('findPipe: production-*(服务模式)与 sidecar-* 管道都认,返回完整路径', () => {
  // 服务模式管道名是 verge-mihomo-production-<hash>,sidecar 模式是 verge-mihomo-sidecar-release-<hash>
  const prodDir = tmpDir(['verge-mihomo-production-abc123', 'other.txt', 'verge-mihomo-x']);
  assert.strictEqual(clashApi.findPipe(prodDir), path.join(prodDir, 'verge-mihomo-production-abc123'));
  const sideDir = tmpDir(['verge-mihomo-sidecar-release-def456', 'other.txt']);
  assert.strictEqual(clashApi.findPipe(sideDir), path.join(sideDir, 'verge-mihomo-sidecar-release-def456'));
  assert.strictEqual(clashApi.findPipe(tmpDir(['other.txt'])), null);
  assert.strictEqual(clashApi.findPipe(path.join(os.tmpdir(), 'no-such-dir-xyz')), null);
  // 真实管道目录:找到时必须是 \\.\pipe\verge-mihomo-<name> 形态
  const real = clashApi.findPipe();
  if (real) assert.ok(real.startsWith('\\\\.\\pipe\\verge-mihomo-'), real);
});

// 假管道:connector 返回一个 EventEmitter 假 sock,记录写出的帧,按脚本回响应
function fakePipe(script, written) {
  return () => {
    const sock = new EventEmitter();
    sock.write = d => {
      written.push(String(d));
      const step = script.shift();
      setTimeout(() => {
        if (step && step.fail) sock.emit('error', new Error(step.fail));
        else if (step) { sock.emit('data', step.data); sock.emit('close'); }
        // step 为空 = 永不响应(测超时)
      }, 2);
    };
    setTimeout(() => sock.emit('connect'), 1);
    return sock;
  };
}

const HTTP200 = body => `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${body}`;
const HTTP404 = body => `HTTP/1.1 404 Not Found\r\n\r\n${body || ''}`;

test('request: GET 成功 → {ok,data};请求帧含方法/路径/Host', async () => {
  const written = [];
  const api = clashApi.createClashApi({
    pipeFinder: () => 'fakepipe',
    connector: fakePipe([{ data: HTTP200(JSON.stringify({ mode: 'rule' })) }], written),
  });
  const r = await api.request('GET', '/configs');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.data, { mode: 'rule' });
  assert.ok(written[0].startsWith('GET /configs HTTP/1.1'));
  assert.ok(written[0].includes('Host: localhost'));
});

test('request: PUT 带 body → JSON 帧 + Content-Length', async () => {
  const written = [];
  const api = clashApi.createClashApi({
    pipeFinder: () => 'fakepipe',
    connector: fakePipe([{ data: HTTP200('') }], written),
  });
  const r = await api.request('PUT', '/proxies/%E7%BB%84', { now: 'node-1' });
  assert.strictEqual(r.ok, true);
  assert.ok(written[0].startsWith('PUT /proxies/%E7%BB%84 HTTP/1.1'));
  assert.ok(written[0].includes('Content-Type: application/json'));
  assert.ok(written[0].includes('Content-Length: ' + Buffer.byteLength('{"now":"node-1"}')));
  assert.ok(written[0].endsWith('{"now":"node-1"}'));
});

test('request: 非 2xx → {ok:false,status}', async () => {
  const api = clashApi.createClashApi({
    pipeFinder: () => 'fakepipe',
    connector: fakePipe([{ data: HTTP404('404 page not found') }], []),
  });
  const r = await api.request('GET', '/versions');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 404);
});

test('request: chunked 响应 → 正确解码 body', async () => {
  // 大响应(如 /proxies 365 个节点)mihomo 用 chunked 编码
  const chunked = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'
    + '7\r\n{"mode"\r\n8\r\n:"rule"}\r\n0\r\n\r\n';
  const api = clashApi.createClashApi({
    pipeFinder: () => 'fakepipe',
    connector: fakePipe([{ data: chunked }], []),
  });
  const r = await api.request('GET', '/configs');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.data, { mode: 'rule' });
});

test('request: 管道不存在 → {ok:false,error} 且不连接', async () => {
  const api = clashApi.createClashApi({ pipeFinder: () => null, connector: () => { throw new Error('should not connect'); } });
  const r = await api.request('GET', '/configs');
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('管道'));
});

test('request: 连接错误 → {ok:false,error}', async () => {
  const api = clashApi.createClashApi({
    pipeFinder: () => 'fakepipe',
    connector: fakePipe([{ fail: 'EPIPE' }], []),
  });
  const r = await api.request('GET', '/configs');
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes('EPIPE'));
});

test('request: 超时 → {ok:false,error:"timeout"}', async () => {
  const api = clashApi.createClashApi({
    pipeFinder: () => 'fakepipe',
    connector: fakePipe([], []), // 永不回响应
    timeoutMs: 80,
  });
  const r = await api.request('GET', '/configs');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'timeout');
});