'use strict';
// ql-ctl 独立 smoke：npx electron scripts/ql-ctl-smoke.js
// 隐藏窗 + createQlViews（带桥 preload）+ main 侧 ctl handler 桩：
// load ops-page.html → hello 应答 {show:true, ownership:'agent', taskName} → 断言遮罩/底部条/状态文案 →
// toast 一次性提示（JS 派发 pointerdown，不受合成输入可见性限制）→ takeOver → 断言遮罩隐藏+文案「你已接管」→
// handBack 往返 → 焦点探测打印 → "CTL SMOKE PASS" exit 0
// fail 用 throw 展开+单一退出路径（Task 4 裁决：process.exit 不保证同步截断）。
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

function fail(msg) { const e = new Error(msg); e.smokeFail = true; throw e; }

async function waitFor(pred, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  fail('timeout waiting ' + what);
}

app.whenReady().then(async () => {
  const killer = setTimeout(() => fail('timeout'), 30000);
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const { createQlViews } = require('../src/ql-views.js');

  // ctl handler 桩（模拟 main.js 真实 IPC；Task 5 只验注入/状态回路，control 真身在 Task 6 接）
  let stubState = { show: true, ownership: 'agent', taskName: 'task-alpha', pageTitle: 'ops 靶页' };
  ipcMain.on('ql-ctl-hello', e => { e.sender.send('ql-ctl-state', stubState); });
  let lastAction = null; // ④b 确认条断言用：stopTask 只应在确认后发出
  ipcMain.on('ql-ctl-action', (e, p) => {
    const a = p && p.action;
    lastAction = a;
    if (a === 'takeOver') stubState = Object.assign({}, stubState, { ownership: 'user' });
    if (a === 'handBack') stubState = Object.assign({}, stubState, { ownership: 'agent' });
    e.sender.send('ql-ctl-state', stubState);
  });

  const qv = createQlViews({ win, emit: () => { } });
  const fixture = 'file:///' + path.join(__dirname, '..', 'tests', 'fixtures', 'ops-page.html').replace(/\\/g, '/');
  qv.open('t1', fixture);
  qv.setBounds('t1', { x: 0, y: 0, width: 800, height: 600 });
  const wc = qv._views.get('t1').webContents;
  await waitFor(() => wc.getURL().startsWith('file://') && wc.getTitle() === 'ops 靶页', 8000, 'fixture load');

  const js = expr => wc.executeJavaScript(expr);

  // ① 遮罩与底部条已注入（agent 态）
  await waitFor(async () => !!(await js("!!document.getElementById('ql-bridge-mask')")), 5000, 'mask injected');
  const barInfo = await js("(function(){var b=document.getElementById('ql-bridge-bar');if(!b)return null;return {text:b.textContent};})()");
  if (!barInfo) fail('bar not injected');
  if (!barInfo.text.includes('接管') || !barInfo.text.includes('停止任务')) fail('bar buttons missing: ' + barInfo.text);
  if (!barInfo.text.includes('🤖 Agent 正在控制')) fail('agent status text wrong: ' + barInfo.text);
  if (!barInfo.text.includes('task-alpha')) fail('taskName missing: ' + barInfo.text);

  // ② 遮罩拦截 + 一次性 toast
  await js("(function(){var m=document.getElementById('ql-bridge-mask');m.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));return 1;})()");
  await waitFor(async () => (await js("document.getElementById('ql-bridge-toast').style.display")) === 'block', 2000, 'toast shown');
  const toastText = await js("document.getElementById('ql-bridge-toast').textContent");
  if (toastText !== '围观中——点「接管」即可操作') fail('toast text wrong: ' + toastText);

  // ③ takeOver → 遮罩隐藏 + 文案「你已接管」+ 按钮变「归还 agent」
  const exposed = await js('typeof window.__qlBridgeCtl');
  if (exposed !== 'undefined') fail('__qlBridgeCtl 不应暴露给页面主世界（审查 I7）');
  await js("(() => { const b = [...document.querySelectorAll('#ql-bridge-bar button')].find(x => x.textContent.trim() === '接管'); if (!b) return 'no-btn'; b.click(); return 'ok'; })()");
  await waitFor(async () => (await js("document.getElementById('ql-bridge-mask').style.display")) === 'none', 3000, 'mask hidden after takeOver');
  const afterTake = await js("document.getElementById('ql-bridge-bar').textContent");
  if (!afterTake.includes('你已接管')) fail('takeOver status text wrong: ' + afterTake);
  if (!afterTake.includes('归还 agent')) fail('takeOver button should be 归还 agent: ' + afterTake);

  // ④ handBack 往返 → 遮罩回来
  await js("(() => { const b = [...document.querySelectorAll('#ql-bridge-bar button')].find(x => x.textContent.trim() === '归还 agent'); if (!b) return 'no-btn'; b.click(); return 'ok'; })()");
  await waitFor(async () => (await js("document.getElementById('ql-bridge-mask').style.display")) === 'block', 3000, 'mask back after handBack');

  // ④b 停止任务=彻底取消：自绘小确认条二次确认（用户验收：原生 dialog 尺寸不可控；
  // 且 showMessageBoxSync 返回数字，主进程解构 {response} 曾致确认按钮无效）
  const clickStop = () => js("(() => { const b = [...document.querySelectorAll('#ql-bridge-bar button')].find(x => x.textContent.trim() === '停止任务'); if (!b) return 'no-btn'; b.click(); return 'ok'; })()");
  lastAction = null; // 只看本段动作（④ 的 handBack 不算）
  await clickStop();
  await waitFor(async () => (await js("document.getElementById('ql-bridge-confirm').style.display")) === 'flex', 2000, 'confirm shown');
  if (lastAction) fail('stopTask must not fire before confirm: ' + lastAction);
  const confirmTxt = await js("document.getElementById('ql-bridge-confirm').textContent");
  if (!confirmTxt.includes('task-alpha')) fail('confirm text missing taskName: ' + confirmTxt);
  // 取消 → 收起 + 不发 stopTask
  await js("document.querySelector('#ql-bridge-confirm [data-qlc=cancel]').click()");
  await waitFor(async () => (await js("document.getElementById('ql-bridge-confirm').style.display")) === 'none', 2000, 'confirm hidden after cancel');
  if (lastAction) fail('cancel must not fire stopTask: ' + lastAction);
  // 再点停止 → 确认 → stopTask 发出
  await clickStop();
  await waitFor(async () => (await js("document.getElementById('ql-bridge-confirm').style.display")) === 'flex', 2000, 'confirm shown again');
  await js("document.querySelector('#ql-bridge-confirm [data-qlc=ok]').click()");
  await waitFor(async () => lastAction === 'stopTask', 2000, 'stopTask fired after confirm');

  // ⑤ 焦点探测（Electron 45，spec builder-note 遗留）：打印结果记入 ledger
  const view = qv._views.get('t1');
  const probe = { wcBlur: typeof wc.blur, wcFocus: typeof wc.focus, viewSetFocusable: typeof view.setFocusable, wcSetFocusable: typeof wc.setFocusable };
  console.log('focus probe: ' + JSON.stringify(probe));

  clearTimeout(killer);
  console.log('CTL SMOKE PASS');
  app.exit(0);
}).catch(e => {
  console.error('SMOKE FAIL: ' + (e && e.message ? e.message : String(e)));
  process.exit(1);
});