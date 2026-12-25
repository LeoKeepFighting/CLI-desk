'use strict';
// ql-views 独立 smoke 脚本：npx electron scripts/ql-view-smoke.js
// exit 0 = PASS；末行 "SMOKE PASS"。独立于主应用：隐藏窗口 + 捕获式 emit。
const { app, BrowserWindow } = require('electron');

const URL = 'https://example.com/';
const TIMEOUT_MS = 10000;

function fail(msg) { console.error('SMOKE FAIL: ' + msg); app.exit(1); }

function waitFor(events, pred, ms) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = events.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error('timeout waiting event'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const events = [];
  const { createQlViews } = require('../src/ql-views.js');
  const qv = createQlViews({ win, emit: ev => events.push(ev) });

  // ① open + 等 view-loaded（10s 超时即 FAIL）
  qv.open('t1', URL);
  if (!qv.has('t1')) fail('has(t1) false after open');
  await waitFor(events, e => e.type === 'view-loaded' && e.tabId === 't1').catch(() => fail('view-loaded timeout'));
  if (!qv.getURL('t1').includes('example.com')) fail('getURL(t1)=' + qv.getURL('t1'));

  // ② setBounds 生效
  qv.setBounds('t1', { x: 0, y: 0, width: 400, height: 300 });
  const b = qv._views.get('t1').getBounds();
  if (b.x !== 0 || b.y !== 0 || b.width !== 400 || b.height !== 300) fail('bounds not applied: ' + JSON.stringify(b));

  // ③ nav reload 不抛错
  qv.nav('t1', 3);

  // ④ 加载中途关闭：不抛错、不留残
  qv.open('t2', URL);
  qv.close('t2');
  if (qv.has('t2')) fail('t2 still present after close');

  console.log('SMOKE PASS');
  app.exit(0);
}).catch(e => fail(e && e.message ? e.message : String(e)));