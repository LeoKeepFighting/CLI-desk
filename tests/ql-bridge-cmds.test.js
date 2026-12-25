'use strict';
// 桥命令面分发单测（计划② Task 6）：fake deps 驱动，验证门控/页解析/副作用/推送语义。
const { test } = require('node:test');
const assert = require('node:assert');
const { createQlControl } = require('../src/ql-control');
const { createQlBridgeCmds } = require('../src/ql-bridge-cmds');
const { E_PROTO } = require('../src/ql-ops');

function mkWc(url) {
  return { getURL: () => url, getTitle: () => 'title:' + url, isDestroyed: () => false };
}
function mkEnv() {
  const ctl = createQlControl();
  const emitted = [];
  const pushed = [];
  const visible = new Set();
  const viewsMap = new Map();
  const calls = { click: [], type: [], wheel: [], navigate: [], js: [], cdp: [], snap: [], open: [], close: [], setVisible: [], setBounds: [] };
  const views = {
    _views: viewsMap,
    open(tabId, url) { calls.open.push([tabId, url]); viewsMap.set(tabId, { webContents: mkWc(url), visible: true }); },
    close(tabId) { calls.close.push(tabId); viewsMap.delete(tabId); },
    setVisible(tabId, v) { calls.setVisible.push([tabId, v]); const e = viewsMap.get(tabId); if (e) e.visible = v; },
    setBounds(tabId, rect) { calls.setBounds.push([tabId, rect]); },
  };
  const snap = {
    snapshot: async (tabId, opts) => { calls.snap.push([tabId, opts]); return { text: 'TXT', refs: new Map() }; },
    invalidate: () => {},
  };
  const ops = {
    click: async (tabId, target) => { calls.click.push([tabId, target]); return { clicked: true }; },
    type: async (tabId, target, text) => { calls.type.push([tabId, target, text]); return { typed: true }; },
    wheel: async (tabId, o) => { calls.wheel.push([tabId, o]); return { scrolled: true }; },
    navigate: async (tabId, url) => {
      if (!/^https?:\/\//i.test(String(url == null ? '' : url))) throw new Error(E_PROTO); // 镜像真 ops 的定格检查
      calls.navigate.push([tabId, url]); return { navigated: url };
    },
    js: async (tabId, code) => { calls.js.push([tabId, code]); return { result: 2 }; },
    cdp: async (tabId, method, params) => { calls.cdp.push([tabId, method, params]); return { frameTree: {} }; },
  };
  const cmds = createQlBridgeCmds({
    getCtl: () => ctl,
    getViews: () => views,
    getSnap: () => snap,
    getOps: () => ops,
    emit: ev => emitted.push(ev),
    pushCtl: tabId => pushed.push(tabId),
    visible,
  });
  return { ctl, emitted, pushed, visible, viewsMap, calls, dispatch: cmds.dispatch };
}
const d = (env, cmd, args, termId) => env.dispatch({ cmd, args, termId });

test('ping → pong + termId 回显', async () => {
  const env = mkEnv();
  const r = await d(env, 'ping', {}, 'T1');
  assert.deepStrictEqual(r, { ok: true, data: { pong: true, termId: 'T1' } });
});

test('未知命令 → ok:false 带 unknown command', async () => {
  const env = mkEnv();
  const r = await d(env, 'nope', {});
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /unknown command/);
});

test('task.create：缺 name 报错；成功返回 taskId 并绑定 termId', async () => {
  const env = mkEnv();
  assert.strictEqual((await d(env, 'task.create', {})).error, '缺少 --name');
  const r = await d(env, 'task.create', { name: '验收' }, 'T1');
  assert.ok(r.ok && r.data.taskId);
  assert.strictEqual(env.ctl.findByTerm('T1'), r.data.taskId);
});

test('tab.open：无任务上下文 → 任务不存在；有则隐藏 view + 挂 agent 页 + emit agent-tab', async () => {
  const env = mkEnv();
  assert.strictEqual((await d(env, 'tab.open', { url: 'http://x/' })).error, '任务不存在');
  await d(env, 'task.create', { name: '验收' }, 'T1');
  const r = await d(env, 'tab.open', { url: 'http://x/', task: '验收' }, 'T1');
  assert.ok(r.ok);
  const { tabId, label } = r.data;
  assert.strictEqual(label, 'p1');
  assert.ok(env.viewsMap.has(tabId));
  assert.strictEqual(env.visible.has(tabId), false); // 创建即隐藏
  assert.ok(env.calls.setBounds.some(([t2, r]) => t2 === tabId && r.x === -20000)); // 离屏创建（视口不为 0）
  assert.ok(env.emitted.some(ev => ev.type === 'agent-tab' && ev.tabId === tabId && ev.taskName === '验收' && ev.url === 'http://x/'));
  const st = env.ctl.ctlStatus(tabId);
  assert.strictEqual(st.ownership, 'agent');
  assert.strictEqual(st.pages[0].origin, 'agent');
});

test('snapshot：过门控、label 传 p<N>、返回 text + pages', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: '验收' }, 'T1');
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: '验收' }, 'T1')).data;
  const r = await d(env, 'snapshot', { page: 'p1', task: '验收' }, 'T1');
  assert.ok(r.ok);
  assert.strictEqual(r.data.text, 'TXT');
  assert.deepStrictEqual(r.data.pages, [{ label: 'p1', tabId }]);
  assert.deepStrictEqual(env.calls.snap[0], [tabId, { label: 'p1', scope: undefined, root: undefined, includeStableLocator: undefined }]);
});

test('user 模式（takeOver 后）click 被拒且零副作用', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  env.ctl.takeOver(tabId);
  const r = await d(env, 'click', { page: 'p1', task: 't', target: '@1' }, 'T1');
  assert.strictEqual(r.error, '用户正在操作');
  assert.strictEqual(env.calls.click.length, 0);
});

test('用户页首触：未挂接 → linkUserPage 翻转 + pushCtl + 放行执行', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  env.viewsMap.set('u1', { webContents: mkWc('http://u/'), visible: true }); // 用户已开的页（未挂任务）
  const r = await d(env, 'click', { page: 'u1', task: 't', target: 'css:#a' }, 'T1');
  assert.ok(r.ok);
  assert.deepStrictEqual(env.pushed, ['u1']);
  assert.strictEqual(env.ctl.ctlStatus('u1').ownership, 'agent');
  assert.strictEqual(env.ctl.ctlStatus('u1').pages[0].origin, 'user');
  assert.deepStrictEqual(env.calls.click, [['u1', 'css:#a']]);
});

test('ops 抛定格文案 → 原样透传（navigate 非 http/https）', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1');
  const r = await d(env, 'navigate', { page: 'p1', task: 't', url: 'ftp://x' }, 'T1');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, E_PROTO);
});

test('task.finish：agent 页 closeView（views.close + tab-removed）；keep 的 agent 页 releasePage（pushCtl）', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId: a1 } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  const r = await d(env, 'task.finish', { task: 't', keep: [a1] }, 'T1');
  assert.ok(r.ok);
  assert.strictEqual(r.data.state, 'finished');
  assert.strictEqual(env.viewsMap.has(a1), true); // keep → 不销毁
  assert.deepStrictEqual(env.pushed, [a1]); // releasePage → 推 ctl 状态
  assert.strictEqual(env.ctl.ctlStatus(a1).ownership, 'user');
  // finished 后一切 agent 命令被拒
  const g = await d(env, 'click', { page: 'p1', task: 't', target: '@1' }, 'T1');
  assert.strictEqual(g.error, '任务已结束');
});

test('task.finish 缺省 keep：agent 页销毁 + tab-removed emit', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId: a1 } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  const r = await d(env, 'task.finish', { task: 't' }, 'T1');
  assert.ok(r.ok);
  assert.strictEqual(env.viewsMap.has(a1), false);
  assert.ok(env.calls.close.includes(a1));
  assert.ok(env.emitted.some(ev => ev.type === 'tab-removed' && ev.tabId === a1));
});

test('tab.close：隐藏不销毁 + emit tab-hidden + visible 移除', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  env.visible.add(tabId);
  const r = await d(env, 'tab.close', { page: 'p1', task: 't' }, 'T1');
  assert.ok(r.ok);
  assert.strictEqual(env.visible.has(tabId), false);
  assert.ok(env.viewsMap.has(tabId)); // 内存策略：不销毁
  assert.ok(env.emitted.some(ev => ev.type === 'tab-hidden' && ev.tabId === tabId));
});

test('tab.list / task.status：不过门控（user_control 也放行），字段齐全', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  env.ctl.takeOver(tabId);
  const list = await d(env, 'tab.list', { task: 't' }, 'T1');
  assert.ok(list.ok);
  assert.deepStrictEqual(list.data, [{ tabId, label: 'p1', url: 'http://x/', title: 'title:http://x/', ownership: 'user', visible: false }]);
  const st = await d(env, 'task.status', {}, 'T1');
  assert.ok(st.ok);
  assert.deepStrictEqual(st.data.tasks.map(t => t.name), ['t']);
  assert.deepStrictEqual(st.data.pages.map(p => [p.label, p.ownership, p.visible]), [['p1', 'user', false]]);
});

test('js / cdp 透传返回值', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  const j = await d(env, 'js', { page: 'p1', task: 't', code: '1+1' }, 'T1');
  assert.deepStrictEqual(j.data, { result: 2 });
  const c = await d(env, 'cdp', { page: 'p1', task: 't', method: 'Page.getFrameTree' }, 'T1');
  assert.deepStrictEqual(c.data, { frameTree: {} });
  assert.deepStrictEqual(env.calls.js, [[tabId, '1+1']]);
  assert.deepStrictEqual(env.calls.cdp, [[tabId, 'Page.getFrameTree', undefined]]);
});// ---- 审查修复（I3/I4/I6/C1）----
test('task.finish keep 标量 coerce 成数组（标量不得被静默忽略）', async () => {
  const env = mkEnv();
  const { taskId } = (await d(env, 'task.create', { name: 't' }, 'T1')).data;
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  const r = await d(env, 'task.finish', { task: 't', keep: tabId }, 'T1'); // 标量字符串
  assert.ok(r.ok);
  assert.strictEqual(env.viewsMap.has(tabId), true); // 标量 keep 应保留该页
  assert.ok(env.pushed.includes(tabId));
  void taskId;
});
test('snapshot：tabId 直给时 label 取任务内真实 label；首触后 pages 含新挂页', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId: a1 } = (await d(env, 'tab.open', { url: 'http://x1/', task: 't' }, 'T1')).data;
  const { tabId: a2 } = (await d(env, 'tab.open', { url: 'http://x2/', task: 't' }, 'T1')).data;
  const r = await d(env, 'snapshot', { page: a2, task: 't' }, 'T1'); // tabId 直给
  assert.ok(r.ok);
  assert.deepStrictEqual(env.calls.snap[0], [a2, { label: 'p2', scope: undefined, root: undefined, includeStableLocator: undefined }]);
  assert.deepStrictEqual(r.data.pages, [{ label: 'p1', tabId: a1 }, { label: 'p2', tabId: a2 }]);
  const env2 = mkEnv();
  await d(env2, 'task.create', { name: 't' }, 'T1');
  env2.viewsMap.set('u1', { webContents: mkWc('http://u/'), visible: true });
  const r2 = await d(env2, 'snapshot', { page: 'u1', task: 't' }, 'T1'); // 空任务首触用户页
  assert.deepStrictEqual(env2.calls.snap[0], ['u1', { label: 'p1', scope: undefined, root: undefined, includeStableLocator: undefined }]);
  assert.deepStrictEqual(r2.data.pages, [{ label: 'p1', tabId: 'u1' }]);
});
test('gated：tabId 无 view 时不挂接（任务已关闭），防陈旧 ref 挂成幽灵页', async () => {
  const env = mkEnv();
  const { taskId } = (await d(env, 'task.create', { name: 't' }, 'T1')).data;
  const r = await d(env, 'click', { page: 'ghost1', task: 't', target: '@1' }, 'T1');
  assert.strictEqual(r.error, '任务已关闭');
  assert.strictEqual(env.calls.click.length, 0);
  assert.strictEqual(env.ctl.getTask(taskId).pages.length, 0); // 不得挂出幽灵页
});
test('click/wheel 派发前后发 busy 握手（遮罩让路）；js 不握手', async () => {
  const env = mkEnv();
  await d(env, 'task.create', { name: 't' }, 'T1');
  const { tabId } = (await d(env, 'tab.open', { url: 'http://x/', task: 't' }, 'T1')).data;
  const sent = [];
  env.viewsMap.get(tabId).webContents.send = (ch, arg) => sent.push([ch, arg]);
  await d(env, 'click', { page: 'p1', task: 't', target: '@1' }, 'T1');
  assert.deepStrictEqual(sent, [['ql-bridge-busy', true], ['ql-bridge-busy', false]]);
  sent.length = 0;
  await d(env, 'wheel', { page: 'p1', task: 't', dy: 100 }, 'T1');
  assert.deepStrictEqual(sent, [['ql-bridge-busy', true], ['ql-bridge-busy', false]]);
  sent.length = 0;
  await d(env, 'js', { page: 'p1', task: 't', code: '1' }, 'T1');
  assert.deepStrictEqual(sent, []);
});
