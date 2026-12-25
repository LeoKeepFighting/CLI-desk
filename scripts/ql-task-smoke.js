'use strict';
// ql-task 端到端 smoke：npx electron scripts/ql-task-smoke.js
// 可见窗 + qlViews + control + cdp/ops/snapshot + 桥命令面（ql-bridge-cmds，与 main 同一份分发）+
// 桥服务器（测试管道名）+ 本地 http server（serve tests/fixtures/）；child_process 经真 CLI 打全链：
// ping → task.create → tab.open → 等 loaded → snapshot 取 ref → click → js 断言 DOM 变化 → type 断言 value →
// 用户页首触翻转（linkUserPage 路径）→ tab.list → task.finish（agent 页销毁、用户页保留）→ 终态断言 →
// finished 后命令被拒 → "TASK SMOKE PASS" exit 0。
// CLI 调用必须异步 spawn：spawnSync 会阻塞 Electron 主循环，管道服务端就 accept 不了连接（实测）。
// fail 用 throw unwind + 单一顶层 catch → process.exit(1)（process.exit 在 Electron 有窗口+pending 异步时不保证同步截断）。
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const TIMEOUT_MS = 60000;
const PIPE = 'cli-desk-ql-bridge-smoke';
const TERM = 'smoke-term';
const CLI = path.join(__dirname, 'ql-bridge-cli.js');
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
// 真 CLI 调用（异步）：成功 exit 0 + stdout JSON；失败 exit 1 + stderr 文案
function runCli(cmd, ...args) {
  return new Promise(resolve => {
    const p = spawn('node', [CLI, cmd, ...args], {
      env: { ...process.env, QL_BRIDGE_PIPE: PIPE, CLI_DESK_TERM_ID: TERM },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch { } resolve({ ok: false, error: 'CLI 超时' }); }, 15000);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(timer); resolve({ ok: false, error: 'CLI spawn 失败: ' + e.message }); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return resolve({ ok: false, error: err.trim() || ('exit ' + code) });
      try { resolve({ ok: true, data: JSON.parse(out.trim()) }); }
      catch { resolve({ ok: false, error: 'stdout 非 JSON: ' + out }); }
    });
  });
}
async function expectOk(p, what) {
  const r = await p;
  if (!r.ok) fail(what + ' 应成功，实际: ' + r.error);
  return r.data;
}
async function expectErr(p, msg, what) {
  const r = await p;
  if (r.ok) fail(what + ' 应失败，实际成功: ' + JSON.stringify(r.data));
  const raw = r.error.replace(/^桥错误: /, ''); // CLI stderr 带前缀
  if (raw !== msg) fail(what + ' 错误文案应定格 "' + msg + '"，实际 "' + raw + '"');
}
app.whenReady().then(async () => {
  const killer = setTimeout(() => { console.error('SMOKE FAIL: timeout ' + TIMEOUT_MS + 'ms'); process.exit(1); }, TIMEOUT_MS); // 安全退出：throw 在 timer 回调里会逃出 catch 链（实测挂死）
  const fixtures = path.join(__dirname, '..', 'tests', 'fixtures');
  const srv = await serve(fixtures);
  const port = srv.address().port;
  const win = new BrowserWindow({ show: true, width: 1100, height: 800, x: 60, y: 60 });
  const { createQlViews } = require('../src/ql-views.js');
  const { createQlCdp } = require('../src/ql-cdp.js');
  const { createQlSnapshot } = require('../src/ql-snapshot.js');
  const { createQlOps } = require('../src/ql-ops.js');
  const { createQlControl } = require('../src/ql-control.js');
  const { createQlBridgeCmds } = require('../src/ql-bridge-cmds.js');
  const { createQlBridgeServer } = require('../src/ql-bridge.js');

  const emitted = [];
  const pushed = [];
  const visible = new Set();
  const qv = createQlViews({ win, emit: ev => emitted.push(ev) });
  const getWc = tabId => { const v = qv._views.get(tabId); return v ? v.webContents : null; };
  const cdp = createQlCdp({ getWebContents: getWc });
  const snap = createQlSnapshot({ getWebContents: getWc, cdp });
  const ops = createQlOps({ cdp, getRefs: tabId => snap.refMap(tabId), invalidateRefs: tabId => snap.invalidate(tabId) });
  const ctl = createQlControl();
  const cmds = createQlBridgeCmds({
    getCtl: () => ctl, getViews: () => qv, getSnap: () => snap, getOps: () => ops,
    emit: ev => emitted.push(ev),
    pushCtl: tabId => {
      pushed.push(tabId);
      // 与 main 的 pushQlCtlState 同形：推 ql-ctl-state 到 preload（smoke 钉住遮罩/条出现与消失）
      const v = qv._views.get(tabId);
      if (!v) return;
      const st2 = ctl.ctlStatus(tabId);
      const state = st2 && (st2.state === 'ready' || st2.state === 'user_control')
        ? { show: true, ownership: st2.ownership, taskName: st2.taskName, pageTitle: '' }
        : { show: false };
      try { v.webContents.send('ql-ctl-state', state); } catch { }
    },
    visible,
  });
  const bridge = createQlBridgeServer({ pipeName: PIPE, log: () => {}, handler: (req, respond) => { cmds.dispatch(req).then(respond, e => respond({ ok: false, error: String((e && e.message) || e) })); } });
  bridge.start();
  // 生产形态：preload hello 应答 ql-ctl-state（show 以任务存活为准）——钉住遮罩+agent 操作组合（审查 C1/I2）
  const { ipcMain } = require('electron');
  ipcMain.on('ql-ctl-hello', e => {
    let tabId = null;
    for (const [id, v] of qv._views) if (v.webContents === e.sender) tabId = id;
    if (tabId == null) return;
    const st2 = ctl.ctlStatus(tabId);
    const state = st2 && (st2.state === 'ready' || st2.state === 'user_control')
      ? { show: true, ownership: st2.ownership, taskName: st2.taskName, pageTitle: '' }
      : { show: false };
    try { e.sender.send('ql-ctl-state', state); } catch { }
  });

  const loaded = tabId => waitFor(() => emitted.some(ev => ev.type === 'view-loaded' && ev.tabId === tabId), 20000, 'view-loaded ' + tabId);
  const bounds = tabId => qv.setBounds(tabId, { x: 120, y: 120, width: 860, height: 560 });
  const url = 'http://127.0.0.1:' + port + '/ops-page.html';

  // 1) ping：termId 回显
  const pong = await expectOk(runCli('ping'), 'ping');
  if (pong.termId !== TERM) fail('ping termId 应回显 ' + TERM + '，实际 ' + pong.termId);

  // 2) task.create（termId 自动绑定）
  const { taskId } = await expectOk(runCli('task.create', '--name', '验收'), 'task.create');
  if (!taskId) fail('task.create 应返回 taskId');

  // 3) tab.open → 隐藏 view + agent 页挂接 + agent-tab 事件
  const opened = await expectOk(runCli('tab.open', '--url', url, '--task', '验收'), 'tab.open');
  if (opened.label !== 'p1') fail('tab.open label 应 p1，实际 ' + opened.label);
  bounds(opened.tabId);
  // 生产形态：hello 应答 show:true 后 preload 注入遮罩；agent 的 click 必须穿过遮罩命中页面（审查 C1）
  await waitFor(async () => (await ops.js(opened.tabId, '!!document.getElementById("ql-bridge-mask")')).result === true, 8000, 'mask injected');
  if (!emitted.some(ev => ev.type === 'agent-tab' && ev.tabId === opened.tabId && ev.taskName === '验收')) fail('缺 agent-tab 事件');
  if (visible.has(opened.tabId)) fail('tab.open 后不应可见');

  // 4) snapshot 取 button ref → click → DOM 标记变化
  const snapd = await expectOk(runCli('snapshot', '--task', '验收', '--page', 'p1'), 'snapshot');
  const m = snapd.text.match(/button \[ref=(\d+)/);
  if (!m) fail('snapshot 应含 button [ref=N]，实际:\n' + snapd.text);
  const ref = m[1];
  await expectOk(runCli('click', '--task', '验收', '--page', 'p1', '--target', ref), 'click ref');
  await waitFor(async () => (await expectOk(runCli('js', '--task', '验收', '--page', 'p1', '--code', 'document.getElementById("marker").textContent'), 'js marker')).result === 'clicked', 8000, 'marker clicked');

  // 5) type（css locator）→ value 断言
  await expectOk(runCli('type', '--task', '验收', '--page', 'p1', '--target', 'css:#inp', '--text', '你好 world'), 'type');
  await waitFor(async () => (await expectOk(runCli('js', '--task', '验收', '--page', 'p1', '--code', 'document.getElementById("inp").value'), 'js value')).result === '你好 world', 8000, 'inp value');

  // 6) 用户页首触翻转：未挂接的 u1 被 click 命令挂进任务（origin=user）并翻 ownership=agent
  qv.open('u1', url);
  await loaded('u1');
  bounds('u1');
  await expectOk(runCli('click', '--task', '验收', '--page', 'u1', '--target', 'css:#btn'), 'click u1（首触翻转）');
  if (!pushed.includes('u1')) fail('首触翻转应 pushCtl(u1)');
  await waitFor(async () => (await ops.js('u1', '!!document.getElementById("ql-bridge-mask")')).result === true, 8000, 'u1 mask after flip'); // Review Focus 2 端到端
  const st = await expectOk(runCli('task.status', '--task', '验收'), 'task.status');
  const u1p = st.pages.find(p => p.tabId === 'u1');
  if (!u1p || u1p.origin !== 'user' || u1p.ownership !== 'agent') fail('u1 应 origin=user ownership=agent，实际 ' + JSON.stringify(u1p));

  // 7) tab.list：两页，agent 页不可见
  const list = await expectOk(runCli('tab.list', '--task', '验收'), 'tab.list');
  if (list.length !== 2) fail('tab.list 应 2 页，实际 ' + list.length);
  if (list.some(p => p.tabId === opened.tabId && p.visible)) fail('agent 页不应可见');

  // 7.5) tab.close 隐藏后视口必须保留（隐藏不得塌缩布局——agent 仍要能操作后台页）
  await expectOk(runCli('tab.close', '--task', '验收', '--page', 'p1'), 'tab.close');
  const vw = (await ops.js(opened.tabId, 'innerWidth + "x" + innerHeight')).result;
  if (vw === '0x0') fail('tab.close 隐藏后视口塌缩为 0×0');
  if (!emitted.some(ev => ev.type === 'tab-hidden' && ev.tabId === opened.tabId)) fail('缺 tab-hidden 事件');

  // 8) task.finish：agent 页销毁（closeView）、用户页保留（releasePage → pushCtl）
  const fin = await expectOk(runCli('task.finish', '--task', '验收'), 'task.finish');
  if (fin.state !== 'finished') fail('finish 后 state 应 finished');
  if (qv._views.has(opened.tabId)) fail('finish 后 agent 页 view 应销毁');
  if (!qv._views.has('u1')) fail('finish 后用户页 view 应保留');
  await waitFor(async () => (await ops.js('u1', '!!document.getElementById("ql-bridge-bar")')).result === false, 8000, 'u1 bar torn down after finish'); // 审查 I2：保留页不留死控件
  if (!pushed.includes('u1')) fail('finish releasePage 应 pushCtl(u1)');

  // 9) finished 后一切 agent 命令被拒（定格文案）
  // p1 被 finish 销毁（view+条目+pages 全清）→ 任务已关闭；u1 保留（条目在、任务 finished）→ 任务已结束
  await expectErr(runCli('click', '--task', '验收', '--page', 'p1', '--target', ref), '任务已关闭', 'finished 后 click 已销毁页');
  await expectErr(runCli('click', '--task', '验收', '--page', 'u1', '--target', 'css:#btn'), '任务已结束', 'finished 后 click 保留页');
  const list2 = await expectOk(runCli('tab.list', '--task', '验收'), 'tab.list after finish');
  const u1b = list2.find(p => p.tabId === 'u1');
  if (!u1b || u1b.ownership !== 'user') fail('finish 后用户页 ownership 应 user，实际 ' + JSON.stringify(u1b));

  console.log('TASK SMOKE PASS');
  clearTimeout(killer);
  bridge.stop();
  srv.close();
  app.exit(0);
}).catch(e => {
  console.error('SMOKE FAIL: ' + ((e && e.message) || e));
  if (e && !e.smokeFail) console.error(e.stack);
  process.exit(1);
});