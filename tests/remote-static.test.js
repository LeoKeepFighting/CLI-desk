const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createRemoteServer } = require('../src/remote-server.js');

function fakeCtx() {
  return {
    listSessions: () => [],
    listProjects: () => [],
    createSession: async () => ({ termId: 'r9' }),
    replay: () => '',
    writeInput: () => {},
    hasSession: () => false,
  };
}
async function withServer(fn) {
  const srv = createRemoteServer({ host: '127.0.0.1', port: 0, getToken: () => 'tok', ctx: fakeCtx(), log: () => {} });
  const url = await srv.start();
  try { return await fn(url, srv); } finally { await srv.stop(); }
}

// 裸路径直接上线：fetch/URL 会先规范化 /../，测不到穿越本身
function rawStatus(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
}

test('GET / → 200 text/html 且含 <div id="app">', () => withServer(async url => {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  assert.match(await res.text(), /<div id="app">/);
}));

test('/app.js /style.css /manifest.webmanifest → 200 且 content-type 正确', () => withServer(async url => {
  const cases = [
    ['app.js', /^text\/javascript/],
    ['style.css', /^text\/css/],
    ['manifest.webmanifest', /^application\/manifest\+json/],
  ];
  for (const [p, re] of cases) {
    const res = await fetch(url + p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-type'), re, p);
    assert.ok((await res.text()).length > 0, p);
  }
}));

test('vendor 三资产 404（手机端不再渲染终端镜像，xterm 静态路由已拆；桌面 renderer 直连 node_modules 与此无关）', () => withServer(async url => {
  for (const p of ['vendor/xterm/xterm.js', 'vendor/xterm/xterm.css', 'vendor/xterm/addon-fit.js']) {
    assert.equal((await fetch(url + p)).status, 404, p);
  }
}));

test('静态资产带 Cache-Control: no-store（手机侧永远拿最新，验收迭代期防旧缓存误判）', () => withServer(async url => {
  for (const p of ['', 'app.js', 'style.css', 'manifest.webmanifest']) {
    const res = await fetch(url + p);
    assert.equal(res.headers.get('cache-control'), 'no-store', p || '/');
  }
}));

test('/../src/main.js 与 /nope → 404', () => withServer(async url => {
  const port = new URL(url).port;
  assert.equal(await rawStatus(port, '/../src/main.js'), 404);
  assert.equal(await rawStatus(port, '/nope'), 404);
  assert.equal((await fetch(url + 'src/main.js')).status, 404);
}));