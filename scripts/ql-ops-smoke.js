'use strict';
// ql-ops 独立 smoke：npx electron scripts/ql-ops-smoke.js
// 可见窗（合成输入要求窗口可见）+ 本地 http server（serve tests/fixtures/）load ops-page.html：
// snapshot 建 refMap → click ref → js 断言标记 → type（css locator）断言 value → navigate 断言 URL+refMap 作废 →
// 旧 ref click 断言定格文案 → 非 http 协议拒绝 → cdp 直通 → wheel → "OPS SMOKE PASS" exit 0
// fail 用 throw  unwind（process.exit 在 Electron 有窗口+pending 异步时不保证同步截断），单一退出路径。
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const TIMEOUT_MS = 30000;
const E_STALE = '引用已失效（页面已导航或元素不存在），请重新 snapshot';
const E_PROTO = '只允许 http/https';

function fail(msg) { const e = new Error(msg); e.smokeFail = true; throw e; }

function serve(dir) {
  return new Promise(resolve => {
    const types = { '.html': 'text/html; charset=utf-8' };
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const rel = path.normalize(u.pathname).replace(/^([/\\])+/, '');
      const f = path.join(dir, rel);
      if (!f.startsWith(dir) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
      res.end(fs.readFileSync(f));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function waitFor(pred, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  fail('timeout waiting ' + what);
}

app.whenReady().then(async () => {
  const killer = setTimeout(() => fail('timeout'), TIMEOUT_MS);
  const fixtures = path.join(__dirname, '..', 'tests', 'fixtures');
  const srv = await serve(fixtures);
  const port = srv.address().port;

  const win = new BrowserWindow({ show: true, width: 800, height: 600 });
  const { createQlViews } = require('../src/ql-views.js');
  const { createQlCdp } = require('../src/ql-cdp.js');
  const { createQlSnapshot } = require('../src/ql-snapshot.js');
  const { createQlOps } = require('../src/ql-ops.js');

  const holder = {};
  const qv = createQlViews({ win, emit: ev => {
    // 与 main.js 同款接线：导航即作废 refMap
    if (ev.type === 'view-nav' && holder.snap) holder.snap.invalidate(ev.tabId);
  } });
  const getWc = tabId => { const v = qv._views.get(tabId); return v ? v.webContents : null; };
  const cdp = createQlCdp({ getWebContents: getWc });
  const snap = createQlSnapshot({ getWebContents: getWc, cdp });
  holder.snap = snap;
  const ops = createQlOps({ cdp, getRefs: t => snap.refMap(t), invalidateRefs: t => snap.invalidate(t) });

  // ① load ops-page.html
  // 必须可见窗：完全隐藏的窗口渲染器丢弃合成鼠标输入（实测 show:false 时事件不到页面；
  // 可见但失焦 / view.setVisible(false) 均正常——生产 view 在主窗内不受影响）。
  // 必须 setBounds：零尺寸视口下布局塌缩、点击坐标全错。
  qv.open('t1', `http://127.0.0.1:${port}/ops-page.html`);
  qv.setBounds('t1', { x: 0, y: 0, width: 800, height: 600 });
  const wc = getWc('t1');
  if (!wc) fail('no webContents for t1');
  await waitFor(() => wc.getURL().includes('ops-page.html') && wc.getTitle() === 'ops 靶页', 8000, 'ops-page load');

  // ② snapshot 建 refMap，找 button ref
  const s1 = await snap.snapshot('t1', { label: 'p1' }).catch(e => fail('snapshot: ' + e.message));
  let btnRef = null;
  for (const [n, info] of s1.refs) if (info.role === 'button') { btnRef = n; break; }
  if (btnRef == null) fail('no button ref in snapshot');

  // ③ click ref → onclick 标记变化
  await ops.click('t1', btnRef).catch(e => fail('click: ' + e.message));
  await waitFor(async () => {
    const r = await ops.js('t1', "document.getElementById('marker').textContent");
    return r.result === 'clicked';
  }, 3000, 'click marker');

  // ④ type（css locator 路径）→ value 断言
  await ops.type('t1', 'css:#inp', '你好 world').catch(e => fail('type: ' + e.message));
  await waitFor(async () => {
    const r = await ops.js('t1', "document.getElementById('inp').value");
    return r.result === '你好 world';
  }, 3000, 'type value');

  // ⑤ navigate → URL 变化 + refMap 作废（view-nav 接线 + navigate 即时作废）
  await ops.navigate('t1', `http://127.0.0.1:${port}/ops-page.html?nav=1`).catch(e => fail('navigate: ' + e.message));
  await waitFor(() => wc.getURL().includes('nav=1'), 5000, 'url nav=1');
  if (snap.refMap('t1') && snap.refMap('t1').size > 0) fail('refMap not invalidated after navigate');

  // ⑥ 非 http(s) 协议拒绝（定格文案）
  await ops.navigate('t1', 'ftp://example/x').then(() => fail('ftp navigate should reject')).catch(e => {
    if (e.smokeFail) throw e;
    if (e.message !== E_PROTO) fail('wrong reject message: ' + e.message);
  });

  // ⑦ 旧 ref 再 click → 引用失效定格文案（Review Focus 4）
  await ops.click('t1', btnRef).then(() => fail('stale ref click should throw')).catch(e => {
    if (e.smokeFail) throw e;
    if (e.message !== E_STALE) fail('wrong stale message: ' + e.message);
  });

  // ⑧ cdp 直通：Page.getFrameTree
  const ft = await ops.cdp('t1', 'Page.getFrameTree').catch(e => fail('cdp passthrough: ' + e.message));
  if (!ft || !ft.frameTree || !ft.frameTree.frame) fail('Page.getFrameTree missing frameTree');

  // ⑨ wheel 不抛
  await ops.wheel('t1', { dx: 0, dy: 120 }).catch(e => fail('wheel: ' + e.message));

  srv.close();
  clearTimeout(killer);
  console.log('OPS SMOKE PASS');
  app.exit(0);
}).catch(e => {
  console.error('SMOKE FAIL: ' + (e && e.message ? e.message : String(e)));
  process.exit(1);
});