'use strict';
// 任务注册表 + 控制状态机单测（计划② Task 2）。纯逻辑，无 I/O。
const { test } = require('node:test');
const assert = require('node:assert');
const { createQlControl } = require('../src/ql-control');

test('createTask → ready + termId 绑定（findByTerm 命中）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('验收', 'term-1');
  assert.ok(taskId);
  const t = c.taskByName('验收');
  assert.strictEqual(t.state, 'ready');
  assert.strictEqual(t.termId, 'term-1');
  assert.deepStrictEqual(t.pages, []);
  assert.strictEqual(c.findByTerm('term-1'), taskId);
});

test('attachPage → label p1/p2 顺序、agent 页初始 ownership=agent', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  assert.deepStrictEqual(c.attachPage(taskId, 'tab-a', 'agent'), { ok: true });
  assert.deepStrictEqual(c.attachPage(taskId, 'tab-b', 'agent'), { ok: true });
  const t = c.taskByName('t');
  assert.deepStrictEqual(t.pages.map(p => p.label), ['p1', 'p2']);
  assert.strictEqual(t.pages[0].ownership, 'agent');
  assert.strictEqual(t.pages[0].origin, 'agent');
});

test('agentGate：agent 页放行 {ok:true}', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-a', 'agent');
  const r = c.agentGate('tab-a');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.page.tabId, 'tab-a');
  assert.strictEqual(r.task.id, taskId);
});

test('agentGate：user 页拒绝，error="用户正在操作"', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-u', 'user'); // ownership='user'
  const r = c.agentGate('tab-u');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, '用户正在操作');
});

test('agentGate：finished 任务拒绝 "任务已结束"；closed 任务拒绝 "任务已关闭"；无任务页 "任务已关闭"', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-a', 'agent');
  c.finishTask(taskId, []);
  assert.strictEqual(c.agentGate('tab-a').error, '任务已结束');
  const c2 = createQlControl();
  const { taskId: id2 } = c2.createTask('t2', 'term');
  c2.attachPage(id2, 'tab-x', 'agent');
  c2.viewGone('tab-x');
  assert.strictEqual(c2.agentGate('tab-x').error, '任务已关闭');
  // 未挂接的 tabId
  assert.strictEqual(c.agentGate('nope').error, '任务已关闭');
});

test('agentTouch：用户页 ownership 翻 agent，flip=true；再触 flip=false', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-u', 'user');
  const r1 = c.agentTouch('tab-u');
  assert.strictEqual(r1.flip, true);
  assert.strictEqual(c.taskByName('t').pages[0].ownership, 'agent');
  const r2 = c.agentTouch('tab-u');
  assert.strictEqual(r2.flip, false);
});

test('takeOver/handBack：ownership 与 task.state 双向迁移（user_control↔ready）；user_control 态 agentTouch 不翻', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-a', 'agent');
  c.takeOver('tab-a');
  const t = c.taskByName('t');
  assert.strictEqual(t.pages[0].ownership, 'user');
  assert.strictEqual(t.state, 'user_control');
  // 用户接管中：agent 触碰不翻（归还才恢复控制），gate 拒绝
  assert.strictEqual(c.agentTouch('tab-a').flip, false);
  assert.strictEqual(c.agentGate('tab-a').error, '用户正在操作');
  c.handBack('tab-a');
  assert.strictEqual(c.taskByName('t').pages[0].ownership, 'agent');
  assert.strictEqual(c.taskByName('t').state, 'ready');
  assert.strictEqual(c.agentGate('tab-a').ok, true);
});

test('finishTask：origin=user 页保留释放；origin=agent 页产生 closeView；keep 内 agent 页转 releasePage；state=finished', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-u', 'user');   // 用户页 → releasePage
  c.attachPage(taskId, 'tab-a1', 'agent'); // agent 页不 keep → closeView
  c.attachPage(taskId, 'tab-a2', 'agent'); // agent 页 keep → releasePage 转用户
  const r = c.finishTask(taskId, ['tab-a2']);
  assert.strictEqual(r.effects.some(e => e.kind === 'releasePage' && e.tabId === 'tab-u'), true);
  assert.strictEqual(r.effects.some(e => e.kind === 'closeView' && e.tabId === 'tab-a1'), true);
  assert.strictEqual(r.effects.some(e => e.kind === 'releasePage' && e.tabId === 'tab-a2'), true);
  assert.strictEqual(r.effects.some(e => e.kind === 'closeView' && e.tabId === 'tab-a2'), false);
  const t = c.taskByName('t');
  assert.strictEqual(t.state, 'finished');
  assert.strictEqual(t.pages.find(p => p.tabId === 'tab-u').ownership, 'user');
  assert.strictEqual(t.pages.find(p => p.tabId === 'tab-a2').ownership, 'user');
});

test('viewGone：含页任务 → closed', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-a', 'agent');
  c.viewGone('tab-a');
  assert.strictEqual(c.taskByName('t').state, 'closed');
});

test('closeTaskPage：pages 空 → finished；非空 → 任务续存', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'tab-a', 'agent');
  c.attachPage(taskId, 'tab-b', 'agent');
  c.closeTaskPage(taskId, 'tab-a');
  assert.strictEqual(c.taskByName('t').state, 'ready'); // 续存
  assert.strictEqual(c.taskByName('t').pages.length, 1);
  c.closeTaskPage(taskId, 'tab-b');
  assert.strictEqual(c.taskByName('t').state, 'finished'); // 空 → finished
});test('getTask：只读快照（pages 为副本）；不存在 → null', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term-1');
  c.attachPage(taskId, 'tab-a', 'agent');
  const g = c.getTask(taskId);
  assert.strictEqual(g.id, taskId);
  assert.strictEqual(g.name, 't');
  assert.strictEqual(g.state, 'ready');
  assert.deepStrictEqual(g.pages, [{ tabId: 'tab-a', label: 'p1', origin: 'agent', ownership: 'agent' }]);
  g.pages.push({}); // 副本：外部改动不渗透内部
  assert.strictEqual(c.getTask(taskId).pages.length, 1);
  assert.strictEqual(c.getTask('t-nope'), null);
});
test('listTasks：全部任务摘要（id/name/termId/state）', () => {
  const c = createQlControl();
  c.createTask('a', 'term-1');
  c.createTask('b', null);
  const list = c.listTasks();
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list.map(t => [t.name, t.state]), [['a', 'ready'], ['b', 'ready']]);
  assert.ok(list.every(t => t.id && 'termId' in t));
});
// ---- 审查修复（I5/I2/I6）----
test('agentGate：user_control 是任务级——接管 p1 后 p2 也被拒（用户正在操作）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.attachPage(taskId, 'a2', 'agent');
  c.takeOver('a1');
  assert.strictEqual(c.agentGate('a2').error, '用户正在操作');
  c.handBack('a1');
  assert.strictEqual(c.agentGate('a2').ok, true); // 归还后恢复
});
test('viewGone：页从任务 pages 移除（不留幽灵页）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.attachPage(taskId, 'a2', 'agent');
  c.viewGone('a1');
  assert.deepStrictEqual(c.getTask(taskId).pages.map(p => p.tabId), ['a2']);
});
test('ctlStatus：带 taskId（main 反查任务用，免重名歧义）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('t', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  assert.strictEqual(c.ctlStatus('a1').taskId, taskId);
});
test('handoverUserPage：挂接到最近存活的任务（跳过 finished），ownership 翻 agent', () => {
  const c = createQlControl();
  const a = c.createTask('A', 'term').taskId;
  const b = c.createTask('B', 'term').taskId;
  c.finishTask(b, []); // B 已结束
  const r = c.handoverUserPage('u1');
  assert.ok(r.ok);
  assert.strictEqual(r.flip, true);
  const st = c.ctlStatus('u1');
  assert.strictEqual(st.taskId, a); // 最近存活 = A
  assert.strictEqual(st.ownership, 'agent');
  const cc = c.createTask('C', 'term').taskId; // 再建一个存活任务
  c.handoverUserPage('u2');
  assert.strictEqual(c.ctlStatus('u2').taskId, cc); // 最近存活 = C（创建序最后）
});
test('handoverUserPage：无存活任务拒绝（定格文案）；已挂接页幂等', () => {
  const c = createQlControl();
  const a = c.createTask('A', 'term').taskId;
  c.finishTask(a, []);
  const r = c.handoverUserPage('u1');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, '没有进行中的任务，无法交给 agent');
  c.createTask('B', 'term');
  const r2 = c.handoverUserPage('u2');
  assert.ok(r2.ok && r2.flip === true);
  const r3 = c.handoverUserPage('u2'); // 已是任务页：幂等不翻
  assert.ok(r3.ok && r3.flip === false);
});
test('handoverUserPage：无存活任务时按 autoName 自动建任务挂接（termId=null，后续页挂同一任务）', () => {
  const c = createQlControl();
  const r = c.handoverUserPage('u1', '必应');
  assert.ok(r.ok);
  assert.strictEqual(r.flip, true);
  const t = c.taskByName('必应');
  assert.ok(t);
  assert.strictEqual(t.state, 'ready');
  assert.strictEqual(t.termId, null); // UI 手动挂接：无终端绑定
  const r2 = c.handoverUserPage('u2', '别的页');
  assert.ok(r2.ok && r2.flip === true);
  assert.strictEqual(c.ctlStatus('u2').taskId, t.id); // 第二页挂到同一自动任务
});
test('unhandoverPage：脱离任务，其余页在则任务续存；再脱离拒绝', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.linkUserPage('q1', taskId); // 挂接的用户页（交给 agent）
  const r = c.unhandoverPage('q1');
  assert.ok(r.ok);
  assert.strictEqual(c.ctlStatus('q1'), null); // 不再是任务页
  const t = c.getTask(taskId);
  assert.deepStrictEqual(t.pages.map(p => p.tabId), ['a1']); // agent 页还在，任务续存
  assert.strictEqual(t.state, 'ready');
  assert.strictEqual(c.unhandoverPage('q1').ok, false); // 幂等拒绝
});
test('unhandoverPage：页尽 → 任务 finished', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.linkUserPage('q1', taskId);
  assert.ok(c.unhandoverPage('q1').ok);
  assert.strictEqual(c.getTask(taskId).state, 'finished');
});
test('ctlStatus：带 origin（渲染进程区分 agent 页/挂接页）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.linkUserPage('q1', taskId);
  assert.strictEqual(c.ctlStatus('a1').origin, 'agent');
  assert.strictEqual(c.ctlStatus('q1').origin, 'user');
});
test('inheritPage：任务内页 window.open 新页 → 继承任务与来源页 origin（agent 页）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  const r = c.inheritPage('a1', 'a2');
  assert.ok(r.ok);
  const st = c.ctlStatus('a2');
  assert.strictEqual(st.taskId, taskId);
  assert.strictEqual(st.origin, 'agent');
  assert.strictEqual(st.ownership, 'agent');
});
test('inheritPage：挂接页（origin=user）开新页 → 继承为挂接页', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.linkUserPage('q1', taskId);
  const r = c.inheritPage('q1', 'q2');
  assert.ok(r.ok);
  const st = c.ctlStatus('q2');
  assert.strictEqual(st.taskId, taskId);
  assert.strictEqual(st.origin, 'user');
  assert.strictEqual(st.ownership, 'user');
});
test('inheritPage：来源页不在任务 / 任务已结束 → 拒绝（不注册，普通标签）', () => {
  const c = createQlControl();
  assert.strictEqual(c.inheritPage('nope', 'x1').ok, false);
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.finishTask(taskId, []);
  assert.strictEqual(c.inheritPage('a1', 'a2').ok, false);
  assert.strictEqual(c.ctlStatus('a2'), null); // 未注册页契约：null
});
test('pauseTask/resumeTask：ready→paused→ready；暂停期 agentGate 拒「任务已暂停」', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  assert.ok(c.pauseTask(taskId).ok);
  assert.strictEqual(c.ctlStatus('a1').state, 'paused');
  const g = c.agentGate('a1');
  assert.strictEqual(g.ok, false);
  assert.strictEqual(g.error, '任务已暂停');
  assert.ok(c.resumeTask(taskId).ok);
  assert.strictEqual(c.ctlStatus('a1').state, 'ready');
  assert.strictEqual(c.agentGate('a1').ok, true);
});
test('pauseTask：user_control 也可暂停；resume 后回 ready', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.takeOver('a1');
  assert.strictEqual(c.ctlStatus('a1').state, 'user_control');
  assert.ok(c.pauseTask(taskId).ok);
  assert.strictEqual(c.ctlStatus('a1').state, 'paused');
  assert.ok(c.resumeTask(taskId).ok);
  assert.strictEqual(c.ctlStatus('a1').state, 'ready');
});
test('pauseTask 拒绝：finished/closed/已暂停；resumeTask 拒绝：非 paused', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  assert.strictEqual(c.pauseTask('nope').ok, false);
  assert.strictEqual(c.resumeTask(taskId).ok, false); // 非 paused 不能 resume
  assert.ok(c.pauseTask(taskId).ok);
  assert.strictEqual(c.pauseTask(taskId).ok, false); // 已暂停
  assert.ok(c.resumeTask(taskId).ok);
  c.finishTask(taskId, []);
  assert.strictEqual(c.pauseTask(taskId).ok, false); // finished 不能暂停
});
test('takeOver：暂停中拒绝（页面本就可操作，不翻状态）', () => {
  const c = createQlControl();
  const { taskId } = c.createTask('T', 'term');
  c.attachPage(taskId, 'a1', 'agent');
  c.pauseTask(taskId);
  assert.strictEqual(c.takeOver('a1').ok, false);
  assert.strictEqual(c.ctlStatus('a1').state, 'paused'); // 状态不被翻走
});
