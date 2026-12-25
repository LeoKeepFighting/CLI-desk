'use strict';
// 速览接管桥：命令面分发（计划② Task 6）。纯逻辑 + 注入 deps，不 require electron——
// main.js 与 smoke 共用同一份分发代码，smoke 经真 CLI 打到的就是这份。
// deps: { getCtl(), getViews(), getSnap(), getOps(), emit(ev), pushCtl(tabId), visible:Set<tabId> }
// dispatch(req:{cmd,args,termId}) → Promise<{ok:true,data}|{ok:false,error}>；error 文案全部定格（Task 2/4）。
// 门控语义：页面级命令（snapshot/click/type/navigate/wheel/js/cdp + tab.close）先过 agentGate；
// task.status / tab.list 不过（agent 轮询控制状态用）；任务管理（create/finish/open/ping）无既有页可门控，不过。
function createQlBridgeCmds(deps) {
  let seq = 0;
  const visible = deps.visible;

  // 任务解析：--task 名字优先；否则 termId 绑定；都没有 → task:null
  function taskOf(req) {
    const ctl = deps.getCtl();
    if (req.args.task != null && req.args.task !== '') {
      const t = ctl.taskByName(String(req.args.task));
      if (!t) return { error: '任务不存在' };
      return { task: ctl.getTask(t.id) };
    }
    if (req.termId) {
      const id = ctl.findByTerm(req.termId);
      if (id) { const g = ctl.getTask(id); if (g) return { task: g }; }
    }
    return { task: null };
  }

  // 页解析：p<N>（任务内 label→tabId）或 tabId 直给；page 缺省取任务首页
  function resolveTarget(req) {
    const tt = taskOf(req);
    if (tt.error) return { error: tt.error };
    const task = tt.task;
    const pageArg = req.args.page;
    if (pageArg == null || pageArg === '') {
      if (!task) return { error: '页面或任务未指定' };
      if (!task.pages.length) return { error: '任务还没有页面' };
      return { tabId: task.pages[0].tabId, task, label: task.pages[0].label };
    }
    const s = String(pageArg);
    if (task) {
      const p = task.pages.find(x => x.label === s);
      if (p) return { tabId: p.tabId, task, label: p.label };
    }
    return { tabId: s, task, label: null };
  }

  // 门控+首触翻转：未挂接的用户页 → linkUserPage（user_control 期间拒）；已挂接 ownership=user → agentTouch；
  // 翻转即 pushCtl（遮罩/条/标签视觉随 ownership 出现）。返回 run(tgt, gate) 的结果。
  async function gated(req, run) {
    const ctl = deps.getCtl();
    const tgt = resolveTarget(req);
    if (tgt.error) throw new Error(tgt.error);
    const entry = ctl.ctlStatus(tgt.tabId);
    if (!entry) {
      if (!tgt.task) throw new Error('任务已关闭');
      if (tgt.task.state === 'user_control') throw new Error('用户正在操作'); // 零副作用：接管期间不挂新页
      const vw = deps.getViews();
      if (!vw || !vw._views.has(tgt.tabId)) throw new Error('任务已关闭'); // 无 view：陈旧 tabId/已彻底关闭，不挂成幽灵页（审查 I6）
      const r = ctl.linkUserPage(tgt.tabId, tgt.task.id);
      if (!r.ok) throw new Error(r.error);
      if (r.flip) deps.pushCtl(tgt.tabId);
    } else if (entry.ownership === 'user') {
      const r = ctl.agentTouch(tgt.tabId);
      if (r.flip) deps.pushCtl(tgt.tabId);
    }
    const g = ctl.agentGate(tgt.tabId);
    if (!g.ok) throw new Error(g.error);
    return run(tgt, g);
  }

  // busy 握手：preload 收到后临时把遮罩 pointer-events 置 none——CDP 合成点击否则会打在遮罩上且 ops 假成功（审查 C1）
  function busy(tabId, on) {
    const views = deps.getViews();
    const v = views && views._views.get(tabId);
    if (v && v.webContents) { try { v.webContents.send('ql-bridge-busy', on); } catch { } }
  }

  // 副作用执行器（spec §6 内存策略）：closeView 销毁 view + 删标签 + 清控制条目；releasePage 推 ctl 状态（遮罩/条消失、标签转用户态）
  function applyEffects(effects) {
    const views = deps.getViews();
    const out = [];
    for (const e of effects || []) {
      if (e.kind === 'closeView') {
        if (views) views.close(e.tabId);
        deps.getCtl().viewGone(e.tabId); // 清控制条目：task.status/tab.list 不留幽灵页（审查 I2）
        visible.delete(e.tabId);
        deps.emit({ type: 'tab-removed', tabId: e.tabId });
        out.push({ kind: e.kind, tabId: e.tabId, done: true });
      } else if (e.kind === 'releasePage') {
        deps.pushCtl(e.tabId);
        out.push({ kind: e.kind, tabId: e.tabId, done: true });
      }
    }
    return out;
  }

  // 任务→页展开（task.status/tab.list 共用；url/title 取自 view 的 webContents）
  function pagesOut(task) {
    const ctl = deps.getCtl();
    const views = deps.getViews();
    const tasks = task ? [task] : ctl.listTasks().map(x => ctl.getTask(x.id)).filter(Boolean);
    const list = [];
    for (const t of tasks) {
      for (const p of t.pages) {
        const v = views && views._views.get(p.tabId);
        const wc = v && v.webContents;
        list.push({
          tabId: p.tabId, label: p.label, taskId: t.id, taskName: t.name, origin: p.origin,
          ownership: p.ownership, visible: visible.has(p.tabId),
          url: wc ? wc.getURL() : '', title: wc ? wc.getTitle() : '',
        });
      }
    }
    return list;
  }

  async function dispatch(req) {
    const ctl = deps.getCtl();
    const args = req.args || {};
    try {
      switch (req.cmd) {
        case 'ping':
          return { ok: true, data: { pong: true, termId: req.termId || null } };
        case 'task.create': {
          if (args.name == null || args.name === '') return { ok: false, error: '缺少 --name' };
          return { ok: true, data: ctl.createTask(String(args.name), req.termId || null) };
        }
        case 'task.finish': {
          const tt = taskOf(req);
          if (tt.error) return { ok: false, error: tt.error };
          const keepRaw = args.keep;
          const keep = Array.isArray(keepRaw) ? keepRaw : (keepRaw == null || keepRaw === '' ? [] : [keepRaw]); // 标量 coerce（审查 I3）
          const r = ctl.finishTask(tt.task.id, keep);
          if (!r.ok) return { ok: false, error: r.error };
          return { ok: true, data: { taskId: tt.task.id, state: 'finished', effects: applyEffects(r.effects) } };
        }
        case 'task.status': {
          const tt = taskOf(req);
          if (tt.error) return { ok: false, error: tt.error };
          const all = ctl.listTasks();
          let tasks = all;
          let pages = pagesOut(null);
          if (tt.task) {
            tasks = all.filter(x => x.id === tt.task.id);
            pages = pages.filter(p => p.taskId === tt.task.id);
          }
          return { ok: true, data: { tasks, pages } };
        }
        case 'tab.open': {
          if (args.url == null || args.url === '') return { ok: false, error: '缺少 --url' };
          const tt = taskOf(req);
          if (tt.error) return { ok: false, error: tt.error };
          if (!tt.task) return { ok: false, error: '任务不存在' };
          const views = deps.getViews();
          if (!views) return { ok: false, error: '速览 view 不可用' };
          const tabId = 'a' + (++seq);
          views.open(tabId, String(args.url));
          // 离屏而非 setVisible(false)：创建即隐藏的 WebContentsView 视口为 0×0（布局塌缩、
          // 合成输入坐标全错，实测）；离屏 bounds 视口正常且用户不可见。内存策略不变：不销毁。
          views.setBounds(tabId, { x: -20000, y: -20000, width: 1280, height: 800 });
          const r = ctl.attachPage(tt.task.id, tabId, 'agent');
          if (!r.ok) { views.close(tabId); return { ok: false, error: r.error }; }
          const g = ctl.getTask(tt.task.id);
          const label = g.pages.length ? g.pages[g.pages.length - 1].label : 'p1';
          deps.emit({ type: 'agent-tab', tabId, url: String(args.url), taskName: tt.task.name });
          return { ok: true, data: { tabId, label } };
        }
        case 'tab.close': {
          const tgt = resolveTarget(req);
          if (tgt.error) return { ok: false, error: tgt.error };
          const g = ctl.agentGate(tgt.tabId); // 已有页：过门控（user_control 期间拒）
          if (!g.ok) return { ok: false, error: g.error };
          const views = deps.getViews();
          if (views) views.setVisible(tgt.tabId, false);
          visible.delete(tgt.tabId);
          deps.emit({ type: 'tab-hidden', tabId: tgt.tabId }); // 渲染进程收进后台列表（不销毁）
          return { ok: true, data: { tabId: tgt.tabId, visible: false } };
        }
        case 'tab.list': {
          const tt = taskOf(req);
          if (tt.error) return { ok: false, error: tt.error };
          return { ok: true, data: pagesOut(tt.task).map(p => ({ tabId: p.tabId, label: p.label, url: p.url, title: p.title, ownership: p.ownership, visible: p.visible })) };
        }
        case 'snapshot':
          return { ok: true, data: await gated(req, async (tgt, g) => {
            // label/pages 取门控后的活任务数据（g.task 是 control 内部对象）：首触挂接/多页 tabId 直给都不错标（审查 I4）
            const live = g.task.pages.find(p => p.tabId === tgt.tabId);
            const label = (live && live.label) || tgt.label || 'p1';
            const r = await deps.getSnap().snapshot(tgt.tabId, { label, scope: args.scope, root: args.root, includeStableLocator: args.includeStableLocator });
            return { text: r.text, pages: g.task.pages.map(p => ({ label: p.label, tabId: p.tabId })) };
          }) };
        case 'click':
          return { ok: true, data: await gated(req, async tgt => {
            busy(tgt.tabId, true); // 合成输入派发前遮罩让路（审查 C1）
            try { return await deps.getOps().click(tgt.tabId, args.target); }
            finally { busy(tgt.tabId, false); }
          }) };
        case 'type':
          return { ok: true, data: await gated(req, tgt => deps.getOps().type(tgt.tabId, args.target, args.text)) };
        case 'navigate':
          return { ok: true, data: await gated(req, tgt => deps.getOps().navigate(tgt.tabId, args.url)) };
        case 'wheel':
          return { ok: true, data: await gated(req, async tgt => {
            busy(tgt.tabId, true);
            try { return await deps.getOps().wheel(tgt.tabId, { dx: args.dx, dy: args.dy }); }
            finally { busy(tgt.tabId, false); }
          }) };
        case 'js':
          return { ok: true, data: await gated(req, tgt => deps.getOps().js(tgt.tabId, args.code)) };
        case 'cdp':
          return { ok: true, data: await gated(req, tgt => deps.getOps().cdp(tgt.tabId, args.method, args.params)) };
        default:
          return { ok: false, error: 'unknown command: ' + req.cmd };
      }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  return { dispatch };
}

module.exports = { createQlBridgeCmds };