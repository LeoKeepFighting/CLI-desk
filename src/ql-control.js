'use strict';
// 速览接管桥：任务注册表 + 控制状态机（计划② Task 2）。纯逻辑，无 I/O、不 require electron。
// 副作用以 effect 描述外置，由 main 执行：{kind:'closeView'|'releasePage', tabId}。
// 语义要点（spec §2/§6 + 计划 Task 2 Interfaces）：
//  - task.state ∈ ready | user_control | finished | closed；ownership 每页独立（agent|user）。
//  - agentGate 是唯一放行路径；error 文案定格（'用户正在操作'/'任务已结束'/'任务已关闭'）。
//  - 用户接管（takeOver → user_control）期间 agentTouch 不翻 ownership——只有 handBack 恢复控制。
const E_USER_OP = '用户正在操作';
const E_FINISHED = '任务已结束';
const E_CLOSED = '任务已关闭';
const E_PAUSED = '任务已暂停'; // 定格文案：agent 脚本据此区分"暂停（可续）"与"结束（不可续）"

function createQlControl() {
  const tasks = new Map();   // taskId -> task
  const byTab = new Map();   // tabId -> { taskId, page }
  let seq = 0;

  const findTask = taskId => tasks.get(taskId) || null;
  const entryOf = tabId => byTab.get(tabId) || null;

  function createTask(name, termId) {
    const taskId = 't' + (++seq);
    tasks.set(taskId, { id: taskId, name: String(name || ''), termId: termId || null, state: 'ready', pages: [] });
    return { taskId };
  }

  function taskByName(name) {
    for (const t of tasks.values()) if (t.name === name) return t;
    return null;
  }

  function findByTerm(termId) {
    if (!termId) return null;
    for (const t of tasks.values()) if (t.termId === termId) return t.id;
    return null;
  }

  function attachPage(taskId, tabId, origin) {
    const t = findTask(taskId);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.state === 'finished') return { ok: false, error: E_FINISHED };
    if (t.state === 'closed') return { ok: false, error: E_CLOSED };
    if (byTab.has(tabId)) return { ok: false, error: 'tab 已挂接' };
    const page = { tabId, label: 'p' + (t.pages.length + 1), origin, ownership: origin === 'user' ? 'user' : 'agent' };
    t.pages.push(page);
    byTab.set(tabId, { taskId, page });
    return { ok: true };
  }

  // 用户页被 agent 首次触碰：挂进任务并翻 ownership（flip=true 供调用方推遮罩/条）
  function linkUserPage(tabId, taskId) {
    if (byTab.has(tabId)) return { ok: true, flip: false };
    const r = attachPage(taskId, tabId, 'user');
    if (!r.ok) return r;
    byTab.get(tabId).page.ownership = 'agent';
    return { ok: true, flip: true };
  }
  // 右键「交给 agent」（用户验收③）：把用户网页页挂到最近存活的 ready/user_control 任务
  // （tasks Map 序=创建序，取最后一个存活）。已是活任务页 → 幂等不翻；所属任务已结束 →
  // 拒绝（control 不支持跨任务移页）。无存活任务且给了 autoName → 自动建任务挂接
  // （UI 手动挂接场景：termId=null 无终端绑定）；autoName 缺省 → 定格文案拒绝。
  function handoverUserPage(tabId, autoName) {
    const e = byTab.get(tabId);
    if (e) {
      const t = findTask(e.taskId);
      if (t && (t.state === 'ready' || t.state === 'user_control')) return { ok: true, flip: false };
      return { ok: false, error: '该页所属任务已结束，无法再交给 agent' };
    }
    let t = null;
    for (const cand of tasks.values()) if (cand.state === 'ready' || cand.state === 'user_control') t = cand;
    if (!t) {
      if (!autoName) return { ok: false, error: '没有进行中的任务，无法交给 agent' };
      t = findTask(createTask(String(autoName), null).taskId);
    }
    return linkUserPage(tabId, t.id);
  }
  // 右键「取消接管」（用户验收反馈②）：把页从任务脱离、交还普通用户标签页。
  // 其余页在 → 任务续存（user_control 不清：其它页可能仍被接管）；页尽 → finished。
  function unhandoverPage(tabId) {
    const e = byTab.get(tabId);
    if (!e) return { ok: false, error: '该页当前不在任务中' };
    const t = findTask(e.taskId);
    if (!t) return { ok: false, error: '任务不存在' };
    const pi = t.pages.findIndex(p => p.tabId === tabId);
    if (pi >= 0) t.pages.splice(pi, 1);
    byTab.delete(tabId);
    if (t.pages.length === 0 && t.state !== 'closed') t.state = 'finished';
    return { ok: true };
  }

  // 继承（用户验收反馈：agent 页里 target=_blank/window.open 开的新标签曾沦为普通页）：
  // 任务内存活页开新页 → 新页入同一任务、继承来源页 origin（agent 页→agent 页，挂接页→挂接页）。
  // 来源页不在任务 / 任务已结束 → 拒绝（新页保持普通标签，零副作用）。
  function inheritPage(fromTabId, tabId) {
    const e = byTab.get(fromTabId);
    if (!e) return { ok: false, error: '来源页不在任务中' };
    const t = findTask(e.taskId);
    if (!t || (t.state !== 'ready' && t.state !== 'user_control')) return { ok: false, error: '任务已结束' };
    return attachPage(t.id, tabId, e.page.origin);
  }

  // 门控：所有 agent 命令先过这里；通过是唯一放行路径
  function agentGate(tabId) {
    const e = entryOf(tabId);
    if (!e) return { ok: false, error: E_CLOSED };
    const t = findTask(e.taskId);
    if (!t || t.state === 'closed') return { ok: false, error: E_CLOSED };
    if (t.state === 'finished') return { ok: false, error: E_FINISHED };
    if (t.state === 'paused') return { ok: false, error: E_PAUSED }; // 暂停=可续：脚本等待后重试即可
    if (t.state === 'user_control') return { ok: false, error: E_USER_OP }; // 用户接管是任务级（审查 I5）
    if (e.page.ownership === 'user') return { ok: false, error: E_USER_OP };
    return { ok: true, page: e.page, task: t };
  }

  // 用户页首次 agent 操作：ownership user→agent；user_control（用户接管中）不翻
  function agentTouch(tabId) {
    const e = entryOf(tabId);
    if (!e) return { flip: false };
    const t = findTask(e.taskId);
    if (!t || t.state === 'user_control' || t.state === 'finished' || t.state === 'closed') return { flip: false };
    if (e.page.ownership !== 'user') return { flip: false };
    e.page.ownership = 'agent';
    return { flip: true };
  }

  // 停止任务（用户验收迭代：停止=可续暂停，不再终结）：ready/user_control → paused。
  // 页面/view 全保留；agent 命令被 agentGate 拒（E_PAUSED）；底条按钮变「继续任务」。
  function pauseTask(taskId) {
    const t = findTask(taskId);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.state !== 'ready' && t.state !== 'user_control') return { ok: false, error: '只有准备中或用户操作中的任务可暂停' };
    t.state = 'paused';
    return { ok: true };
  }
  // 继续任务：paused → ready。页面归属不动（暂停期间用户改过的页保持原 ownership）。
  function resumeTask(taskId) {
    const t = findTask(taskId);
    if (!t) return { ok: false, error: '任务不存在' };
    if (t.state !== 'paused') return { ok: false, error: '任务未处于暂停' };
    t.state = 'ready';
    return { ok: true };
  }

  function takeOver(tabId) {
    const e = entryOf(tabId);
    if (!e) return { ok: false, error: E_CLOSED };
    const t = findTask(e.taskId);
    if (t && t.state === 'paused') return { ok: false, error: '任务已暂停，页面可直接操作' }; // 暂停期间页面本就归用户，不翻状态
    if (!t || t.state === 'closed' || t.state === 'finished') return { ok: false, error: E_CLOSED };
    e.page.ownership = 'user';
    t.state = 'user_control';
    return { ok: true };
  }

  function handBack(tabId) {
    const e = entryOf(tabId);
    if (!e) return { ok: false, error: E_CLOSED };
    const t = findTask(e.taskId);
    if (!t || t.state === 'closed' || t.state === 'finished') return { ok: false, error: E_CLOSED };
    e.page.ownership = 'agent';
    if (t.state === 'user_control') t.state = 'ready';
    return { ok: true };
  }

  function ctlStatus(tabId, url) {
    const e = entryOf(tabId);
    if (!e) return null;
    const t = findTask(e.taskId);
    const out = {
      taskId: t ? t.id : null, // main 反查任务用，免重名歧义（审查 I6）
      ownership: e.page.ownership,
      origin: e.page.origin, // 渲染进程菜单区分：agent 页（彻底关闭）/挂接页（取消接管）
      state: t ? t.state : 'closed',
      taskName: t ? t.name : '',
      pages: t ? t.pages.map(p => ({ tabId: p.tabId, label: p.label, origin: p.origin, ownership: p.ownership })) : [],
    };
    if (url != null) out.url = url;
    return out;
  }

  function finishTask(taskId, keep) {
    const t = findTask(taskId);
    if (!t) return { ok: false, error: '任务不存在', effects: [] };
    const keepSet = new Set(Array.isArray(keep) ? keep : []);
    const effects = [];
    for (const p of t.pages) {
      if (p.origin === 'user' || keepSet.has(p.tabId)) {
        p.ownership = 'user'; // 保留页转用户页：遮罩/条随之消失
        effects.push({ kind: 'releasePage', tabId: p.tabId });
      } else {
        effects.push({ kind: 'closeView', tabId: p.tabId });
      }
    }
    t.state = 'finished';
    return { ok: true, effects };
  }

  // view 在 finish 之外被销毁（等价"彻底关闭"）：任务标记 closed（镜像 ego closed 状态）
  function viewGone(tabId) {
    const e = entryOf(tabId);
    if (!e) return {};
    const t = findTask(e.taskId);
    if (t) {
      if (t.state !== 'finished') t.state = 'closed';
      t.pages = t.pages.filter(p => p.tabId !== tabId); // 不留幽灵页（审查 I2）
    }
    byTab.delete(tabId);
    return {};
  }

  // 用户彻底关闭某页：移除；pages 空 → finished
  function closeTaskPage(taskId, tabId) {
    const t = findTask(taskId);
    const e = entryOf(tabId);
    if (!t || !e || e.taskId !== taskId || e.page.tabId !== tabId) return { ok: false, error: '页面不在任务中', effects: [] };
    t.pages = t.pages.filter(p => p.tabId !== tabId);
    byTab.delete(tabId);
    if (t.pages.length === 0 && t.state !== 'finished') t.state = 'finished';
    return { ok: true, effects: [{ kind: 'releasePage', tabId }] };
  }

  // Task 6：只读 getter（桥命令面 task.status 聚合 / p<N> 解析用；语义零变化）
  function getTask(taskId) {
    const t = tasks.get(taskId);
    if (!t) return null;
    return { id: t.id, name: t.name, termId: t.termId, state: t.state, pages: t.pages.map(p => ({ tabId: p.tabId, label: p.label, origin: p.origin, ownership: p.ownership })) };
  }
  function listTasks() {
    return [...tasks.values()].map(t => ({ id: t.id, name: t.name, termId: t.termId, state: t.state }));
  }
  return { createTask, taskByName, findByTerm, attachPage, linkUserPage, handoverUserPage, unhandoverPage, inheritPage, agentGate, agentTouch, takeOver, handBack, pauseTask, resumeTask, ctlStatus, finishTask, viewGone, closeTaskPage, getTask, listTasks };
}

module.exports = { createQlControl };