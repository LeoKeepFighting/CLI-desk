'use strict';
// ql-snapshot 独立 smoke：npx electron scripts/ql-snapshot-smoke.js
// 隐藏窗口 + example.com → cdp 取 AX 树 → 快照格式化 → 断言头部/anchor/text → "SNAPSHOT SMOKE PASS" exit 0
// 顺带打印全文，供开发期与 ego-browser page.snapshot() 手动 diff。
const { app, BrowserWindow } = require('electron');

const URL = 'https://example.com/';
const TIMEOUT_MS = 20000;

function fail(msg) { console.error('SMOKE FAIL: ' + msg); process.exit(1); } // process.exit 同步截断；app.exit 不拦后续执行

app.whenReady().then(async () => {
  const killer = setTimeout(() => fail('timeout'), TIMEOUT_MS);
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const { createQlViews } = require('../src/ql-views.js');
  const { createQlCdp } = require('../src/ql-cdp.js');
  const { createQlSnapshot } = require('../src/ql-snapshot.js');

  const qv = createQlViews({ win, emit: () => { } });
  const getWc = tabId => { const v = qv._views.get(tabId); return v ? v.webContents : null; };
  const cdp = createQlCdp({ getWebContents: getWc });
  const snap = createQlSnapshot({ getWebContents: getWc, cdp });

  qv.open('t1', URL);
  const wc = getWc('t1');
  if (!wc) fail('webContents missing for t1');
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('load timeout')), TIMEOUT_MS - 2000);
    wc.once('did-finish-load', () => { clearTimeout(t); resolve(); });
  }).catch(e => fail(e.message));

  const r = await snap.snapshot('t1', { label: 'p1' }).catch(e => fail('snapshot: ' + (e && e.message ? e.message : String(e))));
  const text = r.text;
  console.log('----- snapshot text -----');
  console.log(text);
  console.log('-------------------------');
  if (!text.startsWith('[p1 "Example Domain"]')) fail('header mismatch: ' + text.split('\n')[0]);
  if (!text.includes('anchor [ref=')) fail('no anchor with ref');
  if (!/text "/.test(text)) fail('no text leaf');
  if (!snap.refMap('t1') || snap.refMap('t1').size < 1) fail('refMap empty');
  clearTimeout(killer);
  console.log('SNAPSHOT SMOKE PASS');
  app.exit(0);
}).catch(e => fail(e && e.message ? e.message : String(e)));