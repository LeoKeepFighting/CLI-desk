'use strict';
/* global Terminal, FitAddon, Unicode11Addon, WebglAddon, icon, hydrateIcons */

const $ = s => document.querySelector(s);
// 性能计数(P2,测量用):DevTools console 读 __perf;主进程侧 api.perfStats()
window.__perf = { strataMini: 0, clashMini: 0, tree: 0, svcPoll: 0, renderAll: 0, applyStateSkips: 0 };

let state = { sessions: [], extraProjects: [], config: {}, claudePath: null, home: '', userName: '', dark: false };
let search = '';
const expandedMore = new Set(); // 展开了"更多"的项目
const SESSIONS_PREVIEW = 5; // 一级页面每个目录默认只显示最近的几个（置顶的另算）
let sideView = 'main';      // main 项目列表 | archive 已归档

// termId -> tab
const tabs = new Map();
let tabOrder = [];
let activeId = null;
let termSeq = 0;

// ================= 工具 =================
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function baseName(p) {
  const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}
function relTime(ms) {
  const d = Date.now() - ms;
  const m = Math.floor(d / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.floor(h / 24);
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const dt = new Date(ms);
  const sameYear = dt.getFullYear() === new Date().getFullYear();
  return sameYear ? `${dt.getMonth() + 1}月${dt.getDate()}日` : `${dt.getFullYear()}/${dt.getMonth() + 1}/${dt.getDate()}`;
}
function sessionTitle(s) {
  const alias = state.config.aliases?.[s.id];
  if (alias) return alias;
  if (s.title) return s.title;
  if (s.firstPrompt) return s.firstPrompt.split('\n')[0].slice(0, 80);
  return '(无标题会话)';
}
function projectLabel(cwd) {
  if (!cwd) return '?';
  if (state.home && cwd.toLowerCase() === state.home.toLowerCase()) return '用户目录';
  return baseName(cwd);
}
function tabForSession(id) {
  for (const t of tabs.values()) if (t.sessionId === id) return t;
  return null;
}
// 会话状态：running 正在运行（转圈）/ done 跑完了、等你看（橙点）/ '' 无
// 判断依据是 Claude Code 设置的终端标题：工作时是 "◐ …" / "◑ …" 交替，空闲时是 "✳ …"
function tabStatus(t) {
  if (!t || !t.alive) return '';
  if (t.busy) return 'running';
  if (t.done) return 'done';
  return '';
}
const BUSY_TITLE = /^[\u25D0-\u25D3\u25F4-\u25F7\u2800-\u28FF]/;
function setBusy(tab, busy) {
  if (tab.busy === busy) return;
  // 一轮跑完：用户正看着这个会话（窗口也在前台）就不用提醒
  if (tab.busy && !busy) tab.done = !(tab.termId === activeId && document.hasFocus());
  if (busy) tab.done = false;
  tab.busy = busy;
  updateStatusDom();
}
// 只更新状态属性，不重建侧边栏
function updateStatusDom() {
  const byKey = new Map();
  for (const t of tabs.values()) {
    const st = tabStatus(t);
    if (t.sessionId) document.querySelectorAll(`.sess[data-sid="${CSS.escape(t.sessionId)}"]`).forEach(el => { el.dataset.st = st; });
    const prev = byKey.get(t.key) || '';
    byKey.set(t.key, prev === 'running' || st === 'running' ? 'running' : (prev || st));
  }
  document.querySelectorAll('.proj-row[data-key]').forEach(el => { el.dataset.st = byKey.get(el.dataset.key) || ''; });
}
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
function greeting() {
  const h = new Date().getHours();
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 13) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

// ================= 主题 =================
const ANSI = {
  light: {
    black: '#141413', red: '#b5372b', green: '#3b7a3a', yellow: '#9a6a00', blue: '#2c62a8', magenta: '#8a3f9e', cyan: '#1d7487', white: '#8a887f',
    brightBlack: '#73726c', brightRed: '#c9473a', brightGreen: '#4a8f48', brightYellow: '#b27c00', brightBlue: '#3b78c4', brightMagenta: '#a04fb5', brightCyan: '#26879c', brightWhite: '#3d3d3a',
  },
  dark: {
    black: '#4a4945', red: '#e5766b', green: '#8fbf7f', yellow: '#e0b25e', blue: '#7aa8e6', magenta: '#c79be0', cyan: '#6cc3cf', white: '#c2c0b6',
    brightBlack: '#75736c', brightRed: '#f08a80', brightGreen: '#a5d394', brightYellow: '#edc679', brightBlue: '#93bbf0', brightMagenta: '#d6b0ec', brightCyan: '#86d3de', brightWhite: '#faf9f5',
  },
};
function termTheme() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const bg = cssVar('--surface-2');
  return {
    ...ANSI[dark ? 'dark' : 'light'],
    background: bg,
    foreground: cssVar('--text-1'),
    cursor: cssVar('--clay'),
    cursorAccent: bg,
    selectionBackground: dark ? 'rgba(217,119,87,0.35)' : 'rgba(217,119,87,0.25)',
    scrollbarSliderBackground: cssVar('--scroll-thumb'),
    scrollbarSliderHoverBackground: cssVar('--border-strong'),
    scrollbarSliderActiveBackground: cssVar('--border-strong'),
  };
}
function applyTheme() {
  const root = document.documentElement;
  root.dataset.theme = state.dark ? 'dark' : 'light';
  root.dataset.palette = state.config.palette || 'classic';
  const theme = termTheme();
  for (const t of tabs.values()) t.term.options.theme = theme;
  api.setOverlay(cssVar('--surface-1'), cssVar('--text-2'));
}
api.onThemeUpdated(dark => { state.dark = dark; applyTheme(); });

// ================= 项目分组 =================
function isArchived(id) { return (state.config.archived || []).includes(id); }
function isPinnedSession(id) { return (state.config.pinnedSessions || []).includes(id); }

function buildProjects({ ignoreSearch = false, archived = false } = {}) {
  const cfg = state.config;
  const archivedSet = new Set(cfg.archived || []);
  const groups = new Map();
  const ensure = (key, cwd) => {
    let g = groups.get(key);
    if (!g) { g = { key, cwd, sessions: [], updatedAt: 0, extra: false }; groups.set(key, g); }
    return g;
  };
  for (const s of state.sessions) {
    if (s.scripted && !cfg.showScripted) continue;
    if (archived !== archivedSet.has(s.id)) continue;
    const g = ensure(s.key, s.cwd);
    g.sessions.push(s);
    if (s.updatedAt > g.updatedAt) { g.updatedAt = s.updatedAt; g.cwd = s.cwd; }
  }
  if (!archived) for (const p of state.extraProjects) ensure(p.key, p.cwd).extra = true;
  // 已打开但还没写入磁盘的新会话
  const known = new Set(state.sessions.map(s => s.id));
  if (!archived) for (const t of tabs.values()) {
    if (t.sessionId && !known.has(t.sessionId)) {
      const g = ensure(t.key, t.cwd);
      g.sessions.push({ id: t.sessionId, cwd: t.cwd, key: t.key, pending: true, updatedAt: t.createdAt });
      g.updatedAt = Math.max(g.updatedAt, t.createdAt);
    }
  }

  let list = [...groups.values()];
  const hidden = new Set(cfg.hidden || []);
  if (!cfg.showHidden && !archived) list = list.filter(g => !hidden.has(g.key));

  const q = ignoreSearch ? '' : search.trim().toLowerCase();
  if (q) {
    list = list.map(g => {
      if (g.cwd.toLowerCase().includes(q)) return g;
      const ss = g.sessions.filter(s => {
        const t = (sessionTitle(s) + ' ' + (s.firstPrompt || '') + ' ' + (s.lastPrompt || '') + ' ' + s.id).toLowerCase();
        return t.includes(q);
      });
      return ss.length ? { ...g, sessions: ss } : null;
    }).filter(Boolean);
  }

  const pinned = cfg.pinned || [];
  const pinnedS = new Set(cfg.pinnedSessions || []);
  for (const g of list) g.sessions.sort((a, b) => (pinnedS.has(b.id) - pinnedS.has(a.id)) || (b.updatedAt - a.updatedAt));
  const order = cfg.projectOrder || [];
  list.sort((a, b) => {
    const pa = pinned.indexOf(a.key), pb = pinned.indexOf(b.key);
    if (pa !== pb) { if (pa === -1) return 1; if (pb === -1) return -1; return pa - pb; }
    const oa = order.indexOf(a.key), ob = order.indexOf(b.key);
    if (oa === -1 && ob === -1) return b.updatedAt - a.updatedAt; // 都是新项目：新的在前
    if (oa === -1) return -1;
    if (ob === -1) return 1;
    return oa - ob;
  });
  return list;
}

function rememberProjectOrder(projects) {
  const order = state.config.projectOrder || [];
  const known = new Set(order);
  const fresh = projects.filter(g => !known.has(g.key)).sort((a, b) => b.updatedAt - a.updatedAt).map(g => g.key);
  if (!fresh.length) return;
  state.config.projectOrder = [...fresh, ...order];
  api.setConfig({ projectOrder: state.config.projectOrder });
}

// 上移 / 下移：和显示列表里相邻的项目交换位置（置顶的在置顶组内移动）
async function moveProject(key, dir) {
  const cfg = state.config;
  const visible = buildProjects({ ignoreSearch: true });
  const pinned = cfg.pinned || [];
  const isPinned = pinned.includes(key);
  const group = visible.filter(g => pinned.includes(g.key) === isPinned).map(g => g.key);
  const i = group.indexOf(key), j = i + dir;
  if (i < 0 || j < 0 || j >= group.length) return;
  const other = group[j];
  if (isPinned) {
    const p = [...pinned];
    const a = p.indexOf(key), b = p.indexOf(other);
    [p[a], p[b]] = [p[b], p[a]];
    await setCfg({ pinned: p });
  } else {
    const o = [...(cfg.projectOrder || [])];
    const a = o.indexOf(key), b = o.indexOf(other);
    if (a < 0 || b < 0) return;
    [o[a], o[b]] = [o[b], o[a]];
    await setCfg({ projectOrder: o });
  }
}

function findProject(key) {
  return buildProjects({ ignoreSearch: true }).find(g => g.key === key) ||
    (() => { const s = state.sessions.find(x => x.key === key); return s ? { key, cwd: s.cwd, sessions: [] } : null; })();
}

// ================= 侧边栏 =================
function archivedCount() {
  const ids = new Set(state.sessions.map(s => s.id));
  return (state.config.archived || []).filter(id => ids.has(id)).length;
}

function renderSectionHead() {
  const head = $('#section-head');
  const n = archivedCount();
  $('#archive-count').textContent = n ? String(n) : '';
  $('#btn-archive').classList.toggle('hidden', sideView === 'archive');
  if (sideView === 'archive') {
    head.className = 'section-head archive-head';
    head.innerHTML = `<div class="head-title"><button class="back-btn" id="btn-back" title="返回项目列表">${icon('back', 16, 2)}已归档</button><span class="nav-count">${n || ''}</span></div>`;
    $('#btn-back').onclick = () => setSideView('main');
  } else {
    head.className = 'section-head';
    head.innerHTML = `<span>项目</span><button class="icon-btn sm" id="btn-refresh" title="刷新">${icon('refresh', 14)}</button>`;
    $('#btn-refresh').onclick = () => refresh();
  }
  $('#search').placeholder = sideView === 'archive' ? '搜索已归档的会话' : '搜索项目或会话';
}

function setSideView(v) {
  sideView = v;
  search = ''; $('#search').value = '';
  $('#tree').scrollTop = 0;
  renderTree();
}

function sessRow(s, g, { archivedView = false } = {}) {
  const activeTab = tabs.get(activeId);
  const st = tabStatus(tabForSession(s.id));
  const active = activeTab && activeTab.sessionId === s.id;
  const statusEl = `<span class="run-status" title="${st === 'running' ? '正在运行' : st === 'done' ? '已完成' : ''}"><span class="spin"></span><span class="done-dot"></span></span>`;
  const title = s.pending ? '新会话' : sessionTitle(s);
  const tip = s.pending ? '还没开始聊' : [sessionTitle(s), s.firstPrompt && s.firstPrompt !== s.title ? '首条：' + s.firstPrompt.slice(0, 200) : '', s.branch ? '分支：' + s.branch : ''].filter(Boolean).join('\n');
  const pinned = !archivedView && isPinnedSession(s.id);
  const tools = s.pending ? '' : archivedView
    ? `<span class="sess-tools">
        <button class="icon-btn" data-unarch="${esc(s.id)}" title="取消归档">${icon('unarchive', 15)}</button>
        <button class="icon-btn danger" data-del="${esc(s.id)}" title="删除（移到回收站）">${icon('trash', 15)}</button>
      </span>`
    : `<span class="sess-tools">
        <button class="icon-btn" data-arch="${esc(s.id)}" title="归档">${icon('archive', 15)}</button>
        <button class="icon-btn" data-smore="${esc(s.id)}" data-key="${esc(g.key)}" title="更多">${icon('more', 16)}</button>
      </span>`;
  return `<div class="sess${active ? ' active' : ''}${s.pending ? ' pending' : ''}" data-sid="${esc(s.id)}" data-key="${esc(g.key)}" data-st="${st}" title="${esc(tip)}">
    ${pinned ? `<span class="sess-pin" title="已置顶">${icon('pin', 12)}</span>` : ''}
    <span class="sess-title">${esc(title)}</span>
    <span class="sess-time">${s.pending ? '' : relTime(s.updatedAt)}</span>
    ${statusEl}
    ${tools}
  </div>`;
}

function renderArchive() {
  const tree = $('#tree');
  const groups = buildProjects({ archived: true });
  if (!groups.length) {
    tree.innerHTML = `<div class="tree-empty">${search.trim() ? '没有匹配的已归档会话' : '还没有归档的会话<br>鼠标移到会话上，点归档按钮就能收到这里'}</div>`;
    return;
  }
  tree.innerHTML = `<div class="archive-list">${groups.map(g => `
    <div class="group-label" title="${esc(g.cwd)}">${icon('folder', 13)}<span>${esc(projectLabel(g.cwd))}</span><span class="nav-count">${g.sessions.length}</span></div>
    ${g.sessions.map(s => sessRow(s, g, { archivedView: true })).join('')}`).join('')}</div>`;
}

function renderTree() {
  const tree = $('#tree');
  const scroll = tree.scrollTop;
  renderSectionHead();
  if (sideView === 'archive') { renderArchive(); tree.scrollTop = scroll; renderFoot(); return; }
  const projects = buildProjects();
  if (!search.trim()) rememberProjectOrder(projects);
  const cfg = state.config;
  const pinned = new Set(cfg.pinned || []);
  const hidden = new Set(cfg.hidden || []);
  const activeTab = tabs.get(activeId);
  const searching = !!search.trim();

  if (!projects.length) {
    tree.innerHTML = `<div class="tree-empty">${searching ? '没有匹配的会话' : '还没有会话<br>点上面的「新建会话」选一个文件夹开始'}</div>`;
  } else {
    tree.innerHTML = projects.map((g, idx) => {
      // 默认：前 4 个项目展开，其余折叠；用户手动操作过的以用户为准；搜索时全展开
      const userSet = cfg.collapsed && Object.prototype.hasOwnProperty.call(cfg.collapsed, g.key);
      const collapsed = searching ? false : (userSet ? cfg.collapsed[g.key] : idx >= 4);
      const sts = g.sessions.map(s => tabStatus(tabForSession(s.id)));
      const pst = sts.includes('running') ? 'running' : sts.includes('done') ? 'done' : '';
      const showAll = searching || expandedMore.has(g.key);
      // 置顶的、已经打开的会话总是显示；其余只显示最近的几个
      const keep = s => isPinnedSession(s.id) || s.pending || !!tabForSession(s.id);
      const shown = showAll ? g.sessions : g.sessions.filter((s, i) => i < SESSIONS_PREVIEW || keep(s));
      const rest = g.sessions.length - shown.length;
      const sess = shown.map(s => sessRow(s, g)).join('');
      return `<div class="project${collapsed ? ' collapsed' : ''}${hidden.has(g.key) ? ' is-hidden' : ''}" data-key="${esc(g.key)}">
        <div class="proj-row" data-key="${esc(g.key)}" data-st="${pst}" title="${esc(g.cwd)}">
          <span class="chev">${icon('chevron', 14, 2)}</span>
          <span class="proj-icon">${icon('folder', 16)}</span>
          <span class="proj-name">${esc(projectLabel(g.cwd))}</span>
          <span class="proj-meta">
            ${pinned.has(g.key) ? `<span class="proj-pin" title="已置顶">${icon('pin', 13)}</span>` : ''}
            <span class="run-status"><span class="spin"></span><span class="done-dot"></span></span>
            <span class="proj-count">${g.sessions.length || ''}</span>
            <span class="proj-tools">
              <button class="icon-btn sm" data-pmore="${esc(g.key)}" title="更多">${icon('more', 16)}</button>
              <button class="icon-btn sm" data-add="${esc(g.key)}" title="在这个目录新开会话">${icon('plus', 15, 2)}</button>
            </span>
          </span>
        </div>
        <div class="sessions"><div class="inner">
          ${sess || '<div class="sess-empty">还没有会话，点 ＋ 新建</div>'}
          ${rest > 0 ? `<button class="more-btn" data-more="${esc(g.key)}">显示其余 ${rest} 个</button>` : ''}
          ${showAll && !searching && g.sessions.length > SESSIONS_PREVIEW ? `<button class="more-btn" data-less="${esc(g.key)}">收起</button>` : ''}
        </div></div>
      </div>`;
    }).join('');
  }
  tree.scrollTop = scroll;
  renderFoot(projects);
}

function renderFoot(projects) {
  const cfg = state.config;
  const total = state.sessions.filter(s => (!s.scripted || cfg.showScripted) && !isArchived(s.id)).length;
  const running = [...tabs.values()].filter(t => t.alive).length;
  const name = state.userName || '我';
  $('#side-foot').innerHTML = `
    <div class="user-chip" title="${esc(state.home)}">
      <div class="avatar">${esc(name.slice(0, 1).toUpperCase())}</div>
      <div class="user-text">
        <div class="user-name">${esc(name)}</div>
        <div class="user-sub">${running ? `${running} 个运行中 · ` : ''}${(projects || buildProjects({ ignoreSearch: true })).length} 个项目 · ${total} 个会话</div>
      </div>
    </div>
    <button class="icon-btn" id="btn-settings" title="设置">${icon('settings', 18)}</button>`;
  $('#btn-settings').onclick = settingsModal;
}

// ================= 引擎状态（侧边栏底部，Strata /metrics，3 秒轮询）=================
let strataMini = null; // 最近一次 /metrics 数据；null = 拿不到（Strata 没起）
const fmtK = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'K' : String(n);
async function refreshStrataMini() {
  __perf.strataMini++;
  try {
    const r = await api.strataMetrics();
    strataMini = r && r.ok ? r.data : null;
  } catch { strataMini = null; }
  renderStrataMini();
}
function miniTile(label, value, busy) {
  return `<div class="mini-tile${busy ? ' busy' : ''}"><div class="mini-label">${esc(label)}</div><div class="mini-value" title="${esc(value)}">${esc(value)}</div></div>`;
}
function renderStrataMini() {
  const box = $('#usage');
  if (!box) return;
  if (state.config.showUsage === false) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (!strataMini) { box.innerHTML = '<div class="usage-hint">引擎状态：Strata 未启动</div>'; return; }
  const live = strataMini.live || {}, eng = strataMini.engine || {};
  const reqs = Object.values(strataMini.requests || {});
  const last = reqs.length ? reqs.reduce((a, b) => ((b.time || 0) > (a.time || 0) ? b : a), reqs[0]) : null;
  const stateText = live.state === 'generating' ? '生成中' : live.state === 'idle' ? '空闲' : (live.state || '—');
  // 空闲时 live.prompt_total 为 null,退回最近一次请求的占用,比显示 0 有用
  const fill = live.prompt_total != null ? live.prompt_total : (last ? last.prompt_total : null);
  const ctx = eng.max_context && fill != null ? fmtK(fill) + ' / ' + fmtK(eng.max_context) : '—';
  const experts = eng.expert_slots != null && eng.experts ? eng.expert_slots + ' / ' + eng.experts : '—';
  const hit = last && last.hit_rate != null ? (last.hit_rate * 100).toFixed(1) + '%' : '—';
  box.title = 'Strata · ' + (eng.model || '');
  box.innerHTML = `<div class="mini-grid">
    ${miniTile('模型状态', stateText + (live.queued ? ' · 排队' + live.queued : ''), live.state === 'generating')}
    ${miniTile('Context', ctx)}
    ${miniTile('VRAM 专家', experts)}
    ${miniTile('缓存命中', hit)}
  </div>`;
}

// ================= 首页 =================
let homeVisible = false;
function renderHome() {
  const home = $('#home');
  if (activeId) { home.classList.add('hidden'); homeVisible = false; return; }
  const enter = !homeVisible;
  homeVisible = true;
  const scroll = home.scrollTop;
  home.classList.remove('hidden');
  const projects = buildProjects({ ignoreSearch: true }).slice(0, 8);
  const recent = state.sessions
    .filter(s => !s.scripted || state.config.showScripted)
    .filter(s => !(state.config.hidden || []).includes(s.key) && !isArchived(s.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 6);
  const name = state.userName ? `，${state.userName}` : '';
  home.innerHTML = `<div class="home-inner${enter ? ' enter' : ''}">
    <div class="greeting"><span class="spark">${icon('spark', 34)}</span><h1>${greeting()}${esc(name)}</h1></div>
    <div class="composer">
      <div class="composer-prompt">在哪个项目里开始新会话？</div>
      <div class="proj-chips">
        ${projects.map(g => `<button class="proj-chip" data-hnew="${esc(g.key)}" title="${esc(g.cwd)}">${icon('folder', 15)}<span>${esc(projectLabel(g.cwd))}</span></button>`).join('') || '<span class="composer-hint">还没有项目</span>'}
      </div>
      <div class="composer-foot">
        <span class="composer-hint">点项目直接开始，或者从左边接着聊以前的会话</span>
        <button class="btn btn-secondary" id="home-pick">${icon('folderPlus', 15)}选择文件夹…</button>
      </div>
    </div>
    ${recent.length ? `<div class="recent-head"><h2>${icon('clock', 15)}最近的会话</h2></div>
    <div class="recent-grid">
      ${recent.map(s => `<button class="recent-card" data-hopen="${esc(s.id)}" data-key="${esc(s.key)}" title="${esc(s.cwd)}">
        <div class="rc-top">${icon('chat', 15)}</div>
        <div class="rc-title">${esc(sessionTitle(s))}</div>
        <div class="rc-meta"><span>${esc(projectLabel(s.cwd))}</span><span>·</span><span>${relTime(s.updatedAt)}</span></div>
      </button>`).join('')}
    </div>` : ''}
    <div class="home-keys">
      <span><kbd>Ctrl</kbd> <kbd>Tab</kbd> 切换会话</span>
      <span><kbd>Shift</kbd> <kbd>Enter</kbd> 换行</span>
      <span>选中后 <kbd>Ctrl</kbd> <kbd>C</kbd> 复制</span>
      <span><kbd>Ctrl</kbd> <kbd>V</kbd> 粘贴文字或截图，也可以把图片拖进来</span>
      <span>终端里右键：复制 / 粘贴</span>
    </div>
  </div>`;
  home.scrollTop = scroll;
}

$('#home').addEventListener('click', e => {
  const n = e.target.closest('[data-hnew]');
  if (n) { if (svcView) openServiceView(null); if (gateSvc()) { const g = findProject(n.dataset.hnew); if (g) newSessionIn(g.cwd, g.key); } return; }
  const o = e.target.closest('[data-hopen]');
  if (o) { if (svcView) openServiceView(null); if (gateSvc()) openSession(o.dataset.hopen, o.dataset.key); return; }
  if (e.target.closest('#home-pick')) pickFolderAndStart();
});

// ================= 顶栏标签 =================
function tabTitle(t) {
  const s = state.sessions.find(x => x.id === t.sessionId);
  if (s) return sessionTitle(s);
  return t.title || '新会话';
}

function renderTabs() {
  const t = tabs.get(activeId);
  $('#tabbar').innerHTML = t ? `<div class="crumb" title="${esc(t.cwd)}">
      <span class="crumb-proj">${esc(projectLabel(t.cwd))}</span><span class="crumb-sep">/</span><span class="crumb-title">${esc(tabTitle(t))}</span>
    </div>` : '';
  $('#top-actions').innerHTML = t ? `
    <button class="icon-btn" id="ta-folder" title="在资源管理器中打开">${icon('folderOpen', 17)}</button>
    <button class="icon-btn" id="ta-more" title="更多">${icon('more', 18)}</button>` : '';
  if (t) {
    $('#ta-folder').onclick = () => api.openPath(t.cwd);
    $('#ta-more').onclick = e => {
      const r = e.currentTarget.getBoundingClientRect();
      if (t.sessionId && state.sessions.some(s => s.id === t.sessionId)) sessionMenu({ clientX: r.right - 210, clientY: r.bottom + 6 }, t.sessionId, t.key);
      else showMenu(r.right - 210, r.bottom + 6, [{ label: '关闭会话', icon: 'x', run: () => closeTab(t.termId) }]);
    };
  }
}

function renderAll() { __perf.renderAll++; renderTree(); renderTabs(); renderHome(); renderStrataMini(); }

// ================= 终端 =================
function createTab({ sessionId, cwd, key, title, isNew }) {
  const termId = 't' + (++termSeq);
  const wrap = document.createElement('div');
  wrap.className = 'term-wrap';
  $('#terms').appendChild(wrap);
  $('#terms').classList.remove('hidden');

  const term = new Terminal({
    fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei", monospace',
    fontSize: state.config.fontSize || 14,
    lineHeight: 1.2,
    cursorBlink: true,
    scrollback: 3000, // 性能重构 R2:3000 行远超回看需要,renderer 内存大头
    allowProposedApi: true,
    theme: termTheme(),
    windowsPty: { backend: 'conpty' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  try { term.loadAddon(new Unicode11Addon.Unicode11Addon()); term.unicode.activeVersion = '11'; } catch { }
  term.open(wrap);
  try {
    // WebGL 在高分屏/窗口被遮挡时可能按错误缩放建字形缓存，默认用 DOM 渲染
    if (state.config.renderer !== 'webgl') throw 0;
    const gl = new WebglAddon.WebglAddon();
    gl.onContextLoss(() => gl.dispose());
    term.loadAddon(gl);
  } catch { /* 回退到 DOM 渲染 */ }

  const tab = { termId, sessionId, cwd, key, title, term, fit, wrap, alive: false, busy: false, done: false, createdAt: Date.now(), isNew };
  tabs.set(termId, tab);
  tabOrder.push(termId);

  term.attachCustomKeyEventHandler(e => handleKey(tab, e));
  term.onData(d => {
    if (!tab.alive) {
      if (d === '\r') relaunch(tab);
      return;
    }
    // 用户开始输入（不是终端自动回复的控制序列），说明已经看过结果了
    if (tab.done && (d === '\r' || d[0] !== '\x1b')) { tab.done = false; updateStatusDom(); }
    api.write(termId, d);
  });
  term.onTitleChange(title => setBusy(tab, BUSY_TITLE.test(title || '')));
  term.onResize(({ cols, rows }) => { if (tab.alive) sendPtySize(tab, cols, rows); });
  term._core.onRender(() => { if (tab.placeIme) tab.placeIme(); });
  setupImeAnchor(tab);
  setupFileLinks(tab);
  wrap.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    if (term.hasSelection()) { api.writeClipboard(term.getSelection()); term.clearSelection(); }
    // 无选中时不再自己粘贴：Claude Code 开启了鼠标跟踪，右键的鼠标事件
    // 会直接发给它，它自带"右键粘贴"。这里再粘一次就会出现两份。
  });
  wrap.addEventListener('dragover', e => {
    if (![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    $('#terms').classList.add('drop-target');
  });
  wrap.addEventListener('dragleave', e => { if (!wrap.contains(e.relatedTarget)) $('#terms').classList.remove('drop-target'); });
  wrap.addEventListener('drop', e => {
    e.preventDefault();
    $('#terms').classList.remove('drop-target');
    dropFilesInto(tab, e.dataTransfer.files);
  });

  activate(termId);
  return tab;
}

// ---------- 输入法候选框定位 ----------
// 输入法候选框跟着 xterm 隐藏的 textarea 走，textarea 默认跟着"真实光标"。
// Claude Code 会隐藏真实光标、用反色方块画自己的光标，输出后真实光标常停在屏幕底部，
// 候选框就会跑到窗口右下角外面。这里把 textarea 挪到 Claude 画的那个光标上。
function findImeCell(term) {
  const b = term.buffer.active;
  const core = term._core;
  const curRow = b.baseY + b.cursorY - b.viewportY;
  const clamp = (x, y) => ({ x: Math.max(0, Math.min(term.cols - 1, x)), y: Math.max(0, Math.min(term.rows - 1, y)) });
  const hidden = core && core.coreService && core.coreService.isCursorHidden;
  if (!hidden) return curRow >= 0 && curRow < term.rows ? null : clamp(b.cursorX, term.rows - 1);

  let best = null, bestD = Infinity;
  const cell = b.getNullCell();
  for (let y = 0; y < term.rows; y++) {
    const line = b.getLine(b.viewportY + y);
    if (!line) continue;
    for (let x = 0; x < term.cols; x++) {
      if (!line.getCell(x, cell) || !cell.isInverse()) continue;
      const d = Math.abs(y - curRow) * 1000 + Math.abs(x - b.cursorX);
      if (d < bestD) { bestD = d; best = { x, y }; }
    }
  }
  return best || clamp(b.cursorX, curRow);
}

function setupImeAnchor(tab) {
  const { term, wrap } = tab;
  let pending = false;
  const place = () => {
    pending = false;
    if (tab.termId !== activeId) return;
    const dims = term._core && term._core._renderService && term._core._renderService.dimensions;
    const cw = dims && dims.css && dims.css.cell && dims.css.cell.width;
    const ch = dims && dims.css && dims.css.cell && dims.css.cell.height;
    if (!cw || !ch) return;
    const pos = findImeCell(term);
    if (!pos) return; // 真实光标可见且在视口内，用 xterm 默认位置
    const left = pos.x * cw + 'px', top = pos.y * ch + 'px';
    const ta = term.textarea;
    const cv = wrap.querySelector('.composition-view');
    const placeCv = () => {
      if (!cv || !cv.classList.contains('active')) return;
      const maxLeft = Math.max(0, term.cols * cw - cv.offsetWidth);
      const left2 = Math.min(pos.x * cw, maxLeft) + 'px';
      cv.style.left = left2;
      cv.style.top = top;
      if (ta) { ta.style.left = left2; ta.style.top = top; }
    };
    if (ta) { ta.style.left = left; ta.style.top = top; }
    placeCv();
    // xterm 在 compositionupdate 的末尾还会排一次零延时覆盖；等它之后再夹一次，
    // 否则长拼音组字会把辅助输入框推到画布右侧并触发祖先横向滚动。
    if (cv && cv.classList.contains('active')) setTimeout(placeCv, 0);
  };
  // 放到 xterm 自己的定位逻辑之后执行
  const schedule = () => { if (!pending) { pending = true; setTimeout(place, 0); } };
  term.onRender(schedule);
  term.onCursorMove(schedule);
  const ta = term.textarea;
  if (ta) {
    for (const ev of ['focus', 'compositionstart', 'compositionupdate', 'keydown']) {
      ta.addEventListener(ev, () => { setTimeout(place, 0); requestAnimationFrame(place); });
    }
  }
  tab.placeIme = place;
}

async function launch(tab, autoContinue) {
  const { cols, rows } = tab.term;
  tab.ptySize = { cols, rows }; // pty 以这个尺寸启动
  tab.alive = true;
  tab.busy = false;
  tab.done = false;
  if (autoContinue) tab.autoContinue = true;
  if (tab.isNew) {
    tab.sessionId = await api.newSession({ termId: tab.termId, cwd: tab.cwd, cols, rows });
    tab.isNew = false;
    // 新会话的 id 现在才定下来，补写活跃会话记忆（createTab 阶段的 activate 写不了，见其注释）
    if (tab.sessionId) { try { localStorage.setItem('clid:activeSession', tab.sessionId); } catch { } }
  } else {
    await api.resume({ termId: tab.termId, sessionId: tab.sessionId, cwd: tab.cwd, cols, rows, autoContinue: !!tab.autoContinue });
  }
  renderTabs(); renderTree();
}

function relaunch(tab) {
  tab.term.reset();
  // 新会话如果一句话都没说就退出了，磁盘上没有记录，只能重新开一个
  const exists = state.sessions.some(s => s.id === tab.sessionId);
  if (!exists) tab.isNew = true;
  launch(tab, tab.autoContinue);
}

function handleKey(tab, e) {
  const k = e.key;
  if (e.type !== 'keydown') {
    // 被我们处理的组合键，keyup/keypress 也要拦住
    if ((e.ctrlKey && (k === 'v' || k === 'V' || k === 'Tab')) || (e.shiftKey && k === 'Enter')) return false;
    return true;
  }
  if (e.ctrlKey && k === 'Tab') {
    cycleTab(e.shiftKey ? -1 : 1);
    return false;
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && (k === 'c' || k === 'C') && tab.term.hasSelection()) {
    api.writeClipboard(tab.term.getSelection());
    tab.term.clearSelection();
    return false;
  }
  if (e.ctrlKey && !e.altKey && (k === 'v' || k === 'V')) {
    // 必须 preventDefault：否则浏览器还会发原生 paste 事件，
    // xterm 自带的 paste 监听会把剪贴板内容再写一遍，导致粘贴出两份
    e.preventDefault();
    pasteInto(tab);
    return false;
  }
  if (e.shiftKey && !e.ctrlKey && !e.altKey && k === 'Enter') {
    if (tab.alive) api.write(tab.termId, '\x1b\r'); // Claude Code 把 ESC+回车 当作换行
    return false;
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && k === 'Enter') {
    // Ctrl+Enter 也当换行（很多人习惯按这个），同样发 ESC+回车
    if (tab.alive) api.write(tab.termId, '\x1b\r');
    return false;
  }
  if (e.ctrlKey && e.shiftKey && (k === 'W' || k === 'w')) {
    closeTab(tab.termId);
    return false;
  }
  return true;
}

// Claude Code 的"从剪贴板粘贴图片"快捷键：Windows / WSL 是 Alt+V，其他平台是 Ctrl+V
function imagePasteKey() { return state.platform === 'win32' ? '\x1bv' : '\x16'; }

async function pasteInto(tab) {
  if (!tab.alive) return;
  // 剪贴板里是图片时，替用户按下 Claude 的图片粘贴键，Claude 会自己去读剪贴板里的图
  if (await api.clipboardHasImage()) { api.write(tab.termId, imagePasteKey()); return; }
  const text = await api.readClipboard();
  if (text) tab.term.paste(text);
}

// 把文件路径交给 Claude：图片路径会被它识别成 [Image #N]，其他文件就是普通路径
function quotePath(p) { return /[\s"'&()]/.test(p) ? `"${p}"` : p; }
function dropFilesInto(tab, files) {
  if (!tab || !tab.alive) return;
  const paths = [...files].map(f => api.pathForFile(f)).filter(Boolean);
  if (!paths.length) return;
  tab.term.paste(paths.map(quotePath).join(' ') + ' ');
  tab.term.focus();
}

function activate(termId) {
  activeId = termId;
  // 记住活跃会话：重启后开机自动恢复它并注入续接消息（见文件尾的 boot 逻辑）。
  // 只在已有 sessionId 时写：新会话标签页在 createTab 阶段 sessionId 还是 null（launch
  // 之后才赋上），此时写 '' 会把"重启前活跃会话"的记忆抹掉（2026-12-22 排查发现）。
  const cur = tabs.get(termId);
  if (cur && cur.sessionId) { try { localStorage.setItem('clid:activeSession', cur.sessionId); } catch { } }
  for (const t of tabs.values()) t.wrap.classList.toggle('hidden-term', t.termId !== termId);
  const t = tabs.get(termId);
  $('#terms').classList.toggle('hidden', !t);
  if (t) {
    t.done = false; // 点开就算看过了
    requestAnimationFrame(() => {
      try { fitTab(t); } catch { }
      t.term.focus();
      if (t.placeIme) t.placeIme();
    });
  }
  renderAll();
}

function goHome() {
  activeId = null;
  try { localStorage.setItem('clid:activeSession', ''); } catch { }
  for (const t of tabs.values()) t.wrap.classList.add('hidden-term');
  $('#terms').classList.add('hidden');
  renderAll();
}

function cycleTab(dir) {
  if (tabOrder.length < 2) return;
  const i = tabOrder.indexOf(activeId);
  activate(tabOrder[(i + dir + tabOrder.length) % tabOrder.length]);
}

async function closeTab(termId, { force = false } = {}) {
  const t = tabs.get(termId);
  if (!t) return;
  if (!force && t.alive && tabStatus(t) === 'running') {
    const ok = await confirmModal('这个会话正在工作', 'Claude 还在输出，关闭会中断它。对话记录会保留，之后可以从侧边栏接着聊。', '仍然关闭', true);
    if (!ok) return;
  }
  if (t.alive) await api.kill(termId);
  t.term.dispose();
  t.wrap.remove();
  tabs.delete(termId);
  const i = tabOrder.indexOf(termId);
  tabOrder.splice(i, 1);
  if (activeId === termId) {
    const next = tabOrder[Math.min(i, tabOrder.length - 1)];
    if (next) activate(next); else goHome();
  } else renderAll();
}

function openSession(sid, key, autoContinue) {
  const existing = tabForSession(sid);
  if (existing) { activate(existing.termId); return; }
  const s = state.sessions.find(x => x.id === sid);
  if (!s) return;
  const tab = createTab({ sessionId: sid, cwd: s.cwd, key: s.key || key, title: sessionTitle(s), isNew: false });
  if (autoContinue) tab.autoContinue = true;
  requestAnimationFrame(() => { try { fitTab(tab); } catch { } launch(tab, autoContinue); });
}

function newSessionIn(cwd, key) {
  const tab = createTab({ sessionId: null, cwd, key, title: '新会话', isNew: true });
  requestAnimationFrame(() => { try { fitTab(tab); } catch { } launch(tab); });
}

async function pickFolderAndStart() {
  if (!gateSvc()) return;
  const dir = await api.pickFolder();
  if (!dir) return;
  const key = await api.normCwd(dir);
  const cfg = state.config;
  const patch = {};
  if (!state.sessions.some(s => s.key === key) && !state.extraProjects.some(p => p.key === key)) {
    patch.extraProjects = [...(cfg.extraProjects || []), dir];
  }
  if ((cfg.hidden || []).includes(key)) patch.hidden = cfg.hidden.filter(k => k !== key);
  if (Object.keys(patch).length) { await setCfg(patch); await refresh(); }
  newSessionIn(dir, key);
}

api.onData((id, data) => {
  const t = tabs.get(id);
  if (!t) return;
  // ConPTY 的重画以"光标回左上角"(CSI H) 开头；写完这一块再切到新尺寸
  if (t.pendingRepaint && data.includes('[H')) {
    t.pendingRepaint = false;
    t.term.write(data, () => applyPendingSize(t));
    return;
  }
  t.term.write(data);
});
api.onExit((id, code) => {
  const t = tabs.get(id);
  if (!t) return;
  t.alive = false;
  t.busy = false;
  t.done = false;
  t.term.write(`\r\n\x1b[90m────────────\r\n[会话已结束${code ? '，退出码 ' + code : ''}] 按 Enter 重新打开，或关掉这个标签。\x1b[0m\r\n`);
  renderTabs(); renderTree();
});

// 终端区域尺寸变化时重新适配。
// xterm DOM renderer 会把 css.cell.width 重算成 round(真实字符宽*cols)/cols（先取整再分摊），
// 比原始字符宽略大；fit.proposeDimensions 用这个被放大的宽度去 floor 除容器宽，
// 画布就会比容器宽出最多 ~1px*cols 的取整差，右侧被裁。这里用原始未取整的字符宽重算列数。
function fitTab(t) {
  if (!t || t.wrap.classList.contains('hidden-term')) return false;
  const core = t.term._core;
  const rs = core && core._renderService;
  const dpr = (core._coreBrowserService && core._coreBrowserService.dpr) || window.devicePixelRatio || 1;
  const dim = rs && rs.dimensions;
  const deviceCharW = dim && dim.device && dim.device.char && dim.device.char.width;
  const rawCellW = deviceCharW ? deviceCharW / dpr : (dim && dim.css && dim.css.cell && dim.css.cell.width);
  const cellH = dim && dim.css && dim.css.cell && dim.css.cell.height;
  if (!rawCellW || !cellH) return false;
  const cs = getComputedStyle(t.wrap);
  const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  const scrollbar = t.term.options.scrollback === 0 ? 0 : (t.term.options.overviewRuler?.width || 14);
  const availW = Math.max(0, t.wrap.clientWidth - padX - scrollbar);
  const availH = Math.max(0, t.wrap.clientHeight - padY);
  const cols = Math.max(2, Math.floor(availW / rawCellW));
  const rows = Math.max(1, Math.floor(availH / cellH));
  const cur = t.pendingSize || { cols: t.term.cols, rows: t.term.rows };
  if (cols === cur.cols && rows === cur.rows) return false;
  resizeTab(t, cols, rows);
  return true;
}

// 改终端尺寸：先通知 ConPTY，等它那一帧"按旧尺寸重画"写进 xterm 之后，再改 xterm 的尺寸。
// Windows 的 ConPTY 收到 resize 后会先按旧宽度把整屏重画一遍（约 10ms 后），过几十毫秒才按新宽度
// 再画一遍。如果 xterm 先变窄，旧宽度的那一帧会在 xterm 里折行、把屏幕往上顶，顶出去的内容就成了
// 滚动区里的残影（同一段内容出现两次、半截的旧画面）。顺序对了就没有这个问题。
const RESIZE_SETTLE_MS = 120;
function resizeTab(t, cols, rows) {
  if (!t.alive) { t.pendingSize = null; t.term.resize(cols, rows); return; }
  t.pendingSize = { cols, rows };
  t.pendingRepaint = true; // 等 ConPTY 的第一帧重画
  sendPtySize(t, cols, rows);
  clearTimeout(t.pendingTimer);
  t.pendingTimer = setTimeout(() => applyPendingSize(t), RESIZE_SETTLE_MS);
}
function applyPendingSize(t) {
  clearTimeout(t.pendingTimer);
  const p = t.pendingSize;
  t.pendingSize = null; t.pendingRepaint = false;
  if (p && (p.cols !== t.term.cols || p.rows !== t.term.rows)) t.term.resize(p.cols, p.rows);
}
function sendPtySize(t, cols, rows) {
  if (t.ptySize && t.ptySize.cols === cols && t.ptySize.rows === rows) return;
  t.ptySize = { cols, rows };
  api.resize(t.termId, cols, rows);
}
new ResizeObserver(() => {
  const t = tabs.get(activeId);
  fitTab(t);
}).observe($('#stage'));

// ================= 浮层菜单 =================
// items: { label, icon, sub, danger, run } | '-' | { header }
function showMenu(x, y, items) {
  const m = $('#ctx-menu');
  m.innerHTML = items.map((it, i) => {
    if (it === '-') return '<div class="ctx-sep"></div>';
    if (it.header) return `<div class="ctx-label">${esc(it.header)}</div>`;
    return `<div class="ctx-item${it.danger ? ' danger' : ''}" data-i="${i}" title="${esc(it.title || '')}">
      ${it.icon ? icon(it.icon, 16) : ''}<span class="ctx-text">${esc(it.label)}</span>${it.sub ? `<span class="ctx-sub">${esc(it.sub)}</span>` : ''}
    </div>`;
  }).join('');
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 6)) + 'px';
  m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 6)) + 'px';
  m.onclick = e => {
    const el = e.target.closest('.ctx-item');
    if (!el) return;
    hideMenu();
    items[+el.dataset.i].run();
  };
}
function hideMenu() { $('#ctx-menu').classList.add('hidden'); }
document.addEventListener('mousedown', e => { if (!e.target.closest('#ctx-menu')) hideMenu(); });
window.addEventListener('blur', hideMenu);

async function setCfg(patch) {
  state.config = await api.setConfig(patch);
  renderAll();
}
function toggleIn(list, v) {
  const s = new Set(list || []);
  s.has(v) ? s.delete(v) : s.add(v);
  return [...s];
}

function projectMenu(x, y, key) {
  const g = findProject(key);
  if (!g) return;
  const cfg = state.config;
  const isPinned = (cfg.pinned || []).includes(key);
  const isHidden = (cfg.hidden || []).includes(key);
  showMenu(x, y, [
    { label: '在这里新开会话', icon: 'plus', run: () => { if (gateSvc()) newSessionIn(g.cwd, key); } },
    '-',
    { label: isPinned ? '取消置顶' : '置顶', icon: 'pin', run: () => setCfg({ pinned: toggleIn(cfg.pinned, key) }) },
    { label: '上移', icon: 'chevronUp', run: () => moveProject(key, -1) },
    { label: '下移', icon: 'chevronDown', run: () => moveProject(key, 1) },
    { label: '在资源管理器中打开', icon: 'folderOpen', run: () => api.openPath(g.cwd) },
    { label: '复制路径', icon: 'copy', run: () => api.writeClipboard(g.cwd) },
    { label: `归档较早的会话（保留最近 ${SESSIONS_PREVIEW} 个）`, icon: 'archive', run: () => archiveOlder(key) },
    '-',
    {
      label: isHidden ? '取消隐藏' : '隐藏这个项目', icon: isHidden ? 'eye' : 'eyeOff', danger: !isHidden, run: () => {
        const patch = { hidden: toggleIn(cfg.hidden, key) };
        if (!isHidden) patch.extraProjects = (cfg.extraProjects || []).filter(p => !state.extraProjects.find(x => x.cwd === p && x.key === key));
        setCfg(patch).then(refresh);
      },
    },
  ]);
}

function sessionMenu(e, sid, key) {
  const s = state.sessions.find(x => x.id === sid);
  const t = tabForSession(sid);
  const items = [];
  if (s && !(t && t.termId === activeId)) items.push({ label: t ? '切换到这个会话' : '打开并继续', icon: 'chat', run: () => { if (!t && !gateSvc()) return; openSession(sid, key); } });
  if (s) items.push({
    label: '重命名…', icon: 'pencil', run: async () => {
      const v = await inputModal('重命名会话', '只在本工具里显示，不会改动 Claude 的记录。留空恢复原名。', state.config.aliases?.[sid] || sessionTitle(s));
      if (v === null) return;
      const aliases = { ...(state.config.aliases || {}) };
      if (v.trim() && v.trim() !== (s.title || '')) aliases[sid] = v.trim(); else delete aliases[sid];
      await setCfg({ aliases });
    },
  });
  if (s) {
    const arch = isArchived(sid);
    if (!arch) items.push({ label: isPinnedSession(sid) ? '取消置顶' : '置顶', icon: 'pin', run: () => togglePinSession(sid) });
    items.push(arch
      ? { label: '取消归档', icon: 'unarchive', run: () => unarchiveSessions([sid]) }
      : { label: '归档', icon: 'archive', run: () => archiveSessions([sid]) });
    items.push('-');
  }
  items.push({ label: '复制会话 ID', icon: 'copy', run: () => api.writeClipboard(sid) });
  if (s) items.push({ label: '复制继续命令', icon: 'terminal', run: () => api.writeClipboard(`cd "${s.cwd}"; claude --resume ${sid}`) });
  if (t || s) items.push('-');
  if (t) items.push({ label: '关闭会话', icon: 'x', run: () => closeTab(t.termId) });
  if (s) items.push({ label: '删除…', icon: 'trash', danger: true, run: () => deleteSessionFlow(sid) });
  showMenu(e.clientX, e.clientY, items);
}

function newChatMenu() {
  const r = $('#btn-new').getBoundingClientRect();
  const projects = buildProjects({ ignoreSearch: true }).slice(0, 7);
  showMenu(r.left, r.bottom + 4, [
    { header: '在哪个项目里新开会话' },
    ...projects.map(g => ({ label: projectLabel(g.cwd), sub: g.sessions.length ? String(g.sessions.length) : '', icon: 'folder', title: g.cwd, run: () => newSessionIn(g.cwd, g.key) })),
    ...(projects.length ? ['-'] : []),
    { label: '选择文件夹…', icon: 'folderPlus', run: pickFolderAndStart },
  ]);
}

// ================= 归档 / 置顶 / 删除 =================
let toastTimer = null;
function toast(msg, actionLabel, action) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${actionLabel ? `<button id="toast-act">${esc(actionLabel)}</button>` : ''}`;
  el.classList.remove('hidden');
  el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
  if (actionLabel) $('#toast-act').onclick = () => { hideToast(); action(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 5000);
}
function hideToast() { $('#toast').classList.add('hidden'); }

async function archiveSessions(ids, { silent = false } = {}) {
  ids = ids.filter(Boolean);
  if (!ids.length) return;
  const set = new Set(state.config.archived || []);
  ids.forEach(id => set.add(id));
  const pinnedSessions = (state.config.pinnedSessions || []).filter(id => !ids.includes(id));
  await setCfg({ archived: [...set], pinnedSessions });
  if (!silent) toast(ids.length === 1 ? '已归档' : `已归档 ${ids.length} 个会话`, '撤销', () => unarchiveSessions(ids, { silent: true }));
}

async function unarchiveSessions(ids, { silent = false } = {}) {
  const drop = new Set(ids);
  await setCfg({ archived: (state.config.archived || []).filter(id => !drop.has(id)) });
  if (!silent) toast(ids.length === 1 ? '已取消归档，回到项目列表里了' : `已取消归档 ${ids.length} 个会话`, '撤销', () => archiveSessions(ids, { silent: true }));
}

function togglePinSession(id) {
  return setCfg({ pinnedSessions: toggleIn(state.config.pinnedSessions, id) });
}

async function archiveOlder(key) {
  const g = findProject(key);
  if (!g) return;
  const real = g.sessions.filter(x => !x.pending).sort((a, b) => b.updatedAt - a.updatedAt);
  const keepIds = new Set(real.filter(x => !isPinnedSession(x.id)).slice(0, SESSIONS_PREVIEW).map(x => x.id));
  const ids = real.filter(x => !keepIds.has(x.id) && !isPinnedSession(x.id) && !tabForSession(x.id)).map(x => x.id);
  if (!ids.length) { toast(`这个项目没有需要整理的会话`); return; }
  const ok = await confirmModal('归档较早的会话',
    `保留「${projectLabel(g.cwd)}」里最近的 ${SESSIONS_PREVIEW} 个、置顶的和已经打开的会话，其余 ${ids.length} 个移到「已归档」。随时可以取消归档。`,
    `归档 ${ids.length} 个`);
  if (ok) archiveSessions(ids);
}

async function deleteSessionFlow(id) {
  const s = state.sessions.find(x => x.id === id);
  if (!s) return;
  const ok = await confirmModal('删除这个会话？',
    `「${sessionTitle(s)}」的对话记录会移到回收站，之后在 Claude 里也找不到它了。需要的话可以从回收站还原。`,
    '删除', true);
  if (!ok) return;
  const t = tabForSession(id);
  if (t) {
    await closeTab(t.termId, { force: true });
    await new Promise(r => setTimeout(r, 400)); // 等 claude 进程释放文件
  }
  const r = await api.deleteSession(id);
  if (!r.ok) { toast('删除失败：' + r.error); return; }
  applyState(r.state);
  toast('已移到回收站');
}

// ================= 弹窗 =================
function modal(html) {
  $('#modal').innerHTML = html;
  $('#modal-mask').classList.remove('hidden');
}
function closeModal() { $('#modal-mask').classList.add('hidden'); $('#modal').innerHTML = ''; tabs.get(activeId)?.term.focus(); }

function inputModal(title, hint, value) {
  return new Promise(resolve => {
    modal(`<h3>${esc(title)}</h3>
      <div class="field"><input type="text" class="text-input" id="m-input" value="${esc(value)}" spellcheck="false">
      <div class="field-hint">${esc(hint)}</div></div>
      <div class="modal-btns"><button class="btn btn-ghost" id="m-cancel">取消</button><button class="btn btn-primary" id="m-ok">保存</button></div>`);
    const inp = $('#m-input');
    inp.focus(); inp.select();
    const done = v => { closeModal(); resolve(v); };
    $('#m-ok').onclick = () => done(inp.value);
    $('#m-cancel').onclick = () => done(null);
    inp.onkeydown = e => { if (e.key === 'Enter') done(inp.value); if (e.key === 'Escape') done(null); };
  });
}

function confirmModal(title, text, okText, danger) {
  return new Promise(resolve => {
    modal(`<h3>${esc(title)}</h3><div class="modal-text">${esc(text)}</div>
      <div class="modal-btns"><button class="btn btn-ghost" id="m-cancel">取消</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="m-ok">${esc(okText || '确定')}</button></div>`);
    const done = v => { closeModal(); resolve(v); };
    $('#m-ok').onclick = () => done(true);
    $('#m-cancel').onclick = () => done(false);
    $('#m-ok').focus();
  });
}

function segmented(id, options, value) {
  return `<div class="segmented" id="${id}">${options.map(([v, label]) =>
    `<button data-v="${v}" class="${v === value ? 'on' : ''}">${esc(label)}</button>`).join('')}</div>`;
}
function bindSegmented(id) {
  const el = $('#' + id);
  el.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    el.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  };
  return () => el.querySelector('button.on')?.dataset.v;
}

function settingsModal() {
  const c = state.config;
  modal(`<h3>设置</h3>
    <div class="field">
      <div class="field-label">外观</div>
      ${segmented('s-appearance', [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']], c.appearance || 'system')}
    </div>
    <div class="field">
      <div class="field-label">配色</div>
      ${segmented('s-palette', [['classic', '经典米色'], ['modern', '新版中性灰']], c.palette || 'classic')}
    </div>
    <label class="check-row"><input type="checkbox" id="s-sync" ${c.syncClaudeTheme !== false ? 'checked' : ''}>
      <span>让 Claude 的配色跟着浅色 / 深色走<div class="field-hint">关掉后 Claude 用你自己在 /config 里设的主题。已经打开的会话要重新打开才会换。</div></span></label>
    <label class="check-row"><input type="checkbox" id="s-scripted" ${c.showScripted ? 'checked' : ''}><span>显示脚本会话（claude -p / SDK 调用产生的）</span></label>
    <label class="check-row"><input type="checkbox" id="s-hidden" ${c.showHidden ? 'checked' : ''}><span>显示已隐藏的项目</span></label>
    <label class="check-row"><input type="checkbox" id="s-usage" ${c.showUsage !== false ? 'checked' : ''}><span>在侧边栏显示引擎状态（模型状态 / 上下文 / VRAM 专家 / 缓存命中）</span></label>
    ${state.platform === 'win32' ? `<div class="field">
      <div class="field-label">状态栏跟随窗口宽度重排</div>
      ${segmented('s-slr', [['1', '每秒'], ['2', '2 秒'], ['5', '5 秒'], ['0', '关闭']], String(c.statuslineRefresh ?? 1))}
      <div class="field-hint">窗口变窄后，Claude 不会重新生成状态栏，只会把它截成"…"。开启后按这个间隔检查一次宽度；宽度和内容都没变时直接复用上次的结果，开销很小。对之后打开的会话生效。</div>
    </div>` : ''}
    <div class="field">
      <div class="field-label">网页链接打开方式</div>
      ${segmented('s-link', [['quicklook', '右侧速览窗'], ['system', '系统浏览器']], c.linkTarget || 'quicklook')}
      <div class="field-hint">速览窗只支持 Windows；其他环境自动用系统浏览器。</div>
    </div>
    <div class="field">
      <div class="field-label">手机远程（局域网）</div>
      <label class="check-row"><input type="checkbox" id="s-remote" ${c.remoteEnabled ? 'checked' : ''}><span>允许同一局域网的手机查看会话并回复<div class="field-hint">手机同局域网扫码即用；重启 cli-desk 不用重扫。「重新生成 token」会把已配对手机全部踢下线，需要重扫。</div></span></label>
      <div id="s-remote-panel" style="display:none;margin-top:12px;">
        <img id="s-remote-qr" width="180" height="180" alt="配对二维码" style="display:block;background:#fff;border-radius:8px;padding:6px;">
        <div style="display:flex;align-items:stretch;gap:8px;margin-top:10px;">
          <div id="s-remote-url" style="flex:1;min-width:0;font-size:12px;line-height:1.5;word-break:break-all;padding:6px 8px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-3);"></div>
          <button class="btn btn-secondary" id="s-remote-copy" style="flex:none;">复制</button>
        </div>
        <button class="btn btn-secondary" id="s-remote-regen" style="margin-top:8px;">重新生成 token</button>
      </div>
    </div>
    <div class="field">
      <div class="field-label">启动 claude 时附加的参数</div>
      <input type="text" class="text-input" id="s-args" value="${esc(c.claudeArgs || '')}" placeholder="例如 --dangerously-skip-permissions --model opus" spellcheck="false">
      <div class="field-hint">默认带 --dangerously-skip-permissions：Claude 改文件、执行命令都不再逐个确认。不想要就删掉它。对之后打开的会话生效。</div>
    </div>
    <div class="field">
      <div class="field-label">终端字号</div>
      <input type="number" class="text-input" id="s-font" min="10" max="24" value="${c.fontSize || 14}" style="width:110px">
      <div class="field-hint">Claude 路径：${esc(state.claudePath || '没找到 claude，将通过 cmd 调用')}</div>
    </div>
    <div class="modal-btns"><button class="btn btn-ghost" id="m-cancel">取消</button><button class="btn btn-primary" id="m-ok">保存</button></div>`);
  const getAppearance = bindSegmented('s-appearance');
  const getPalette = bindSegmented('s-palette');
  const getLink = bindSegmented('s-link');
  const getSlr = state.platform === 'win32' ? bindSegmented('s-slr') : () => String(c.statuslineRefresh ?? 1);
  // 手机远程配对面板：remoteSetEnabled 即时生效，不进下面"保存"的 setCfg 补丁
  const remotePanel = $('#s-remote-panel');
  const remoteQr = $('#s-remote-qr');
  const remoteUrlEl = $('#s-remote-url');
  function renderRemoteInfo(info) {
    if (!info || !info.url) {
      remoteQr.removeAttribute('src');
      remoteUrlEl.textContent = '拿不到配对地址：无局域网 IPv4 或端口绑定失败（详见 cli-desk 日志 [remote]）';
    } else {
      remoteQr.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(info.qrSvg || '');
      remoteUrlEl.textContent = info.url;
    }
    remotePanel.style.display = '';
  }
  async function refreshRemotePanel() {
    try { renderRemoteInfo(await api.remotePairInfo()); }
    catch (e) { remoteUrlEl.textContent = '获取配对信息失败：' + ((e && e.message) || e); remotePanel.style.display = ''; }
  }
  $('#s-remote').onchange = async e => {
    const on = e.target.checked;
    try {
      await api.remoteSetEnabled(on);
      if (on) await refreshRemotePanel();
      else remotePanel.style.display = 'none';
    } catch { remotePanel.style.display = 'none'; }
  };
  $('#s-remote-copy').onclick = () => {
    const u = remoteUrlEl.textContent || '';
    if (u.startsWith('http')) api.writeClipboard(u);
  };
  $('#s-remote-regen').onclick = async () => {
    try { renderRemoteInfo(await api.remoteRegenerate()); }
    catch (e) { remoteUrlEl.textContent = '重新生成失败：' + ((e && e.message) || e); }
  };
  // 真相在主进程：面板打开时用 remote:state 同步开关；已启用则直接拉配对信息展示
  (async () => {
    try {
      const st = await api.remoteState();
      const on = !!(st && st.enabled);
      $('#s-remote').checked = on;
      if (on) refreshRemotePanel();
    } catch { }
  })();
  $('#m-cancel').onclick = closeModal;
  $('#m-ok').onclick = async () => {
    const fontSize = Math.max(10, Math.min(24, parseInt($('#s-font').value, 10) || 14));
    await setCfg({
      appearance: getAppearance(),
      palette: getPalette(),
      syncClaudeTheme: $('#s-sync').checked,
      showScripted: $('#s-scripted').checked,
      showHidden: $('#s-hidden').checked,
      showUsage: $('#s-usage').checked,
      linkTarget: getLink(),
      statuslineRefresh: Number(getSlr()) || 0,
      claudeArgs: $('#s-args').value.trim(),
      fontSize,
    });
    for (const t of tabs.values()) t.term.options.fontSize = fontSize;
    closeModal();
    // 外观切换后主进程会推送 theme:updated；配色切换在这里直接应用
    requestAnimationFrame(applyTheme);
    fitTab(tabs.get(activeId));
  };
}

// ================= 事件绑定 =================
$('#tree').addEventListener('click', e => {
  const ar = e.target.closest('[data-arch]');
  if (ar) { e.stopPropagation(); archiveSessions([ar.dataset.arch]); return; }
  const ua = e.target.closest('[data-unarch]');
  if (ua) { e.stopPropagation(); unarchiveSessions([ua.dataset.unarch]); return; }
  const dl = e.target.closest('[data-del]');
  if (dl) { e.stopPropagation(); deleteSessionFlow(dl.dataset.del); return; }
  const sm = e.target.closest('[data-smore]');
  if (sm) { e.stopPropagation(); const r = sm.getBoundingClientRect(); sessionMenu({ clientX: r.left, clientY: r.bottom + 4 }, sm.dataset.smore, sm.dataset.key); return; }
  const less = e.target.closest('[data-less]');
  if (less) { expandedMore.delete(less.dataset.less); renderTree(); return; }
  const add = e.target.closest('[data-add]');
  if (add) { e.stopPropagation(); if (svcView) openServiceView(null); if (gateSvc()) { const g = findProject(add.dataset.add); if (g) newSessionIn(g.cwd, g.key); } return; }
  const pm = e.target.closest('[data-pmore]');
  if (pm) { e.stopPropagation(); const r = pm.getBoundingClientRect(); projectMenu(r.left, r.bottom + 4, pm.dataset.pmore); return; }
  const more = e.target.closest('[data-more]');
  if (more) { expandedMore.add(more.dataset.more); renderTree(); return; }
  const sess = e.target.closest('.sess');
  if (sess) {
    if (svcView) openServiceView(null);
    if (gateSvc()) {
      const t = tabForSession(sess.dataset.sid);
      if (t) activate(t.termId); else openSession(sess.dataset.sid, sess.dataset.key);
    }
    return;
  }
  const row = e.target.closest('.proj-row');
  if (row) {
    const key = row.dataset.key;
    const el = row.parentElement;
    const collapsed = !el.classList.contains('collapsed');
    el.classList.toggle('collapsed', collapsed);
    state.config.collapsed = { ...(state.config.collapsed || {}), [key]: collapsed };
    api.setConfig({ collapsed: state.config.collapsed });
  }
});
$('#tree').addEventListener('contextmenu', e => {
  e.preventDefault();
  const sess = e.target.closest('.sess');
  if (sess) { if (!sess.classList.contains('pending')) sessionMenu(e, sess.dataset.sid, sess.dataset.key); return; }
  const row = e.target.closest('.proj-row');
  if (row) projectMenu(e.clientX, e.clientY, row.dataset.key);
});


$('#search').addEventListener('input', e => { search = e.target.value; renderTree(); });
$('#search').addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.value = ''; search = ''; renderTree(); } });
$('#btn-new').onclick = () => { if (svcView) openServiceView(null); if (gateSvc()) newChatMenu(); };
$('#btn-archive').onclick = () => setSideView('archive');
$('.wordmark').addEventListener('dblclick', goHome);
function setCollapsed(v) {
  $('#app').classList.toggle('side-collapsed', v);
  $('#btn-expand').classList.toggle('hidden', !v);
  api.setConfig({ sidebarCollapsed: v });
  state.config.sidebarCollapsed = v;
  requestAnimationFrame(() => { fitTab(tabs.get(activeId)); });
}
$('#btn-collapse').onclick = () => setCollapsed(true);
$('#btn-expand').onclick = () => setCollapsed(false);

$('#modal-mask').addEventListener('mousedown', e => { if (e.target.id === 'modal-mask') closeModal(); });
window.addEventListener('focus', () => {
  const t = tabs.get(activeId);
  if (t && t.done) { t.done = false; updateStatusDom(); }
});
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#modal-mask').classList.contains('hidden')) closeModal();
  if (e.ctrlKey && e.key === 'Tab') { e.preventDefault(); cycleTab(e.shiftKey ? -1 : 1); }
});

// 侧边栏拖动调整宽度
(() => {
  const rz = $('#resizer'), side = $('#sidebar');
  let dragging = false;
  rz.addEventListener('mousedown', e => { dragging = true; rz.classList.add('dragging'); e.preventDefault(); });
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    side.style.width = Math.max(220, Math.min(520, e.clientX)) + 'px';
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false; rz.classList.remove('dragging');
    api.setConfig({ sidebarWidth: parseInt(side.style.width, 10) });
    fitTab(tabs.get(activeId));
  });
})();

// ================= 统一节拍(R1) =================
// 单个 1s 驱动全部周期任务;窗口隐藏(收托盘/最小化)全暂停,恢复立即补跑一轮。
// pty 数据流与事件驱动 IPC 不经过这里,终端输出与远程 PWA 不受影响。
const ticks = new Map();
function addTick(name, fn, everyMs) { ticks.set(name, { fn, every: everyMs, last: Date.now() }); }
function removeTick(name) { ticks.delete(name); }
setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  for (const t of ticks.values()) if (now - t.last >= t.every) { t.last = now; try { t.fn(); } catch (e) { console.error(e); } } // 终审 Minor 3:单任务抛错不拖垮其余任务(恢复旧独立 interval 的隔离性)
}, 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) for (const t of ticks.values()) t.last = 0;
});

// ================= 数据 =================
// R3:与主进程 M2 双保险——完全相同的 state 不重绘(哈希=渲染层收到的完整对象,
// 含 config/dark,主题与配置变化都会命中"变")
let lastStateHash = null;
function applyState(s) {
  const h = JSON.stringify(s);
  if (h === lastStateHash) { __perf.applyStateSkips++; return; }
  lastStateHash = h;
  const paletteChanged = s.config.palette !== state.config.palette || s.dark !== state.dark;
  state = s;
  if (paletteChanged) applyTheme();
  renderAll();
}
async function refresh() { applyState(await api.getSessions()); }
api.onSessionsUpdate(applyState);

// boot 链路诊断：写 localStorage 环形缓冲 + console。main 侧可经 console-message 转发进 acDbg，
// 渲染进程单独也能事后取回（DevTools/CDP 读 __acBoot）。排查"重启自动恢复没触发"用。
function acBootLog(m) {
  try {
    const arr = JSON.parse(localStorage.getItem('__acBoot') || '[]');
    arr.push(new Date().toISOString().slice(11, 23) + ' ' + m);
    localStorage.setItem('__acBoot', JSON.stringify(arr.slice(-40)));
  } catch { }
  console.log('[ac-boot] ' + m);
}

(async () => {
  acBootLog('boot start');
  hydrateIcons();
  const s = await api.getSessions();
  acBootLog('sessions=' + (s.sessions || []).length);
  if (s.config.sidebarWidth) $('#sidebar').style.width = s.config.sidebarWidth + 'px';
  if (s.config.sidebarCollapsed) { $('#app').classList.add('side-collapsed'); $('#btn-expand').classList.remove('hidden'); }
  state = s;
  if (s.platform === 'win32') $('#btn-ego').classList.remove('hidden');
  applyTheme();
  renderAll();
  // 重启自动接任务：恢复关机前活跃的那个会话并注入续接消息（main.js scheduleAutoContinue）。
  // 只恢复这一个；其他会话等用户自己点，不注入。
  // 恢复必须推迟到 DOMContentLoaded：createTab 里调用的 setupFileLinks 定义在 files.js，
  // 而 files.js 在本文件之后才加载。boot IIFE 在 await getSessions 处让出后，IPC 回包
  // 可能赶在 files.js 执行之前恢复执行 → createTab 抛 ReferenceError → 被 catch 吞掉，
  // 自动恢复无声无息地死掉（2026-12-22 用 CDP+reload 在实例里实测抓到的根因）。
  // DOMContentLoaded 时所有同步 <script> 保证已执行完毕。
  const restore = () => {
    try {
      const last = localStorage.getItem('clid:activeSession');
      acBootLog('last=' + last);
      const hit = !!(last && s.sessions.some(x => x.id === last));
      acBootLog('match=' + hit);
      if (hit) openSession(last, undefined, true);
    } catch (e) { acBootLog('RESTORE-ERR ' + ((e && e.stack) || e)); }
  };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', restore, { once: true });
  else restore();
  // 引擎状态每 3 秒刷新一次
  refreshStrataMini();
  addTick('strataMini', refreshStrataMini, 3000);
  // 每分钟刷新一次"x 分钟前"和问候语
  addTick('tree', () => { __perf.tree++; renderTree(); if (!activeId) renderHome(); }, 60000);
})();

// ================= 服务(Strata / Hindsight) =================
let svcState = null;
let svcView = null; // null | 'strata' | 'hindsight'
let svcVersionsCache = null;   // M3:开面板首拉一次 versions,之后冻结显示(重开面板重取)
let svcVersionsTried = false;

function svcReady() { return !!(svcState && svcState.gateReady); }
function gateSvc() {
  if (svcReady()) return true;
  toast((svcState && svcState.gateReason) || '服务启动中');
  return false;
}

const SVC_DOT = { up: 'green', starting: 'yellow', down: 'red', error: 'red', unknown: 'gray' };
// ---- 服务行:骨架建一次,状态推送只更新类名/文字(不重建 DOM,免得打断浮窗拖拽) ----
let svcNavBuilt = false;
let svcPending = { strata: false }; // false | 'starting' | 'stopping';过渡中开关禁用(连点去抖)
function buildSvcNav() {
  const nav = $('#svc-nav');
  if (!nav || svcNavBuilt) return;
  svcNavBuilt = true;
  nav.innerHTML = `
    <div class="svc-row" data-svc="strata" title="查看 Strata 状态">
      <span class="svc-dot gray" id="svcd-strata"></span>
      <span class="svc-name">Strata</span>
      <span class="svc-model-btn disabled" id="svc-model-btn" title="选择模型"><span class="txt" id="svc-model-txt">模型</span><span class="chev">▾</span></span>
      <span class="switch" id="svc-sw-strata" title="启动 / 停止 Strata"></span>
    </div>
    <div class="svc-row" data-svc="hindsight" title="查看 Hindsight 状态">
      <span class="svc-dot gray" id="svcd-hindsight"></span>
      <span class="svc-name">Hindsight</span>
      <span class="svc-retry" id="svc-retry" style="display:none">重试</span>
      <span class="svc-state" id="svc-hs-state"></span>
    </div>`;
  $('#svc-sw-strata').addEventListener('click', e => { e.stopPropagation(); onStrataSwitch(); });
  $('#svc-model-btn').addEventListener('click', e => { e.stopPropagation(); onModelBtnClick(); });
  $('#svc-retry').addEventListener('click', e => { e.stopPropagation(); onHindsightRetry(); });
}
function updateSvcRows() {
  buildSvcNav();
  const nav = $('#svc-nav');
  if (!nav) return;
  const s = svcState || { strata: { state: 'unknown' }, hindsight: { state: 'unknown' } };
  const st = s.strata.state, hs = s.hindsight.state;
  // 过渡态落地即解锁(以探测为准,不做乐观翻转)
  if (svcPending.strata === 'stopping' && (st === 'down' || st === 'error')) svcPending.strata = false;
  if (svcPending.strata === 'starting' && (st === 'up' || st === 'error')) svcPending.strata = false;
  nav.querySelectorAll('.svc-row').forEach(r => r.classList.toggle('active', r.dataset.svc === svcView));
  // Strata:点 + 开关
  $('#svcd-strata').className = 'svc-dot ' + (SVC_DOT[st] || 'gray');
  const on = st === 'up' || st === 'starting';
  $('#svc-sw-strata').className = 'switch' + (on ? ' on' : '') + (svcPending.strata ? ' busy' : '');
  // 审查 M1:引擎起来了浮窗还开着 → 收掉(浮窗只在停止状态下有意义)
  if (on && modelPop.open) { modelPop.open = false; closeModelPop(); }
  // 模型按钮:引擎运行/过渡中禁用(浮窗与文字在模型任务里接)
  const mb = $('#svc-model-btn');
  mb.classList.toggle('disabled', on || !!svcPending.strata);
  mb.title = (on || svcPending.strata) ? '引擎运行中 — 停止后才能换模型' : '选择模型';
  renderModelBtnText(); // 只读缓存,不重建浮窗 DOM(拖拽不被 3s 轮询打断)
  // Hindsight:无开关;Strata 停着=跟随;失败才出重试
  const strataUp = st === 'up';
  let hsTxt = '跟随 Strata', showRetry = false, hsDot = 'gray';
  if (strataUp) {
    if (hs === 'up') { hsTxt = '运行中'; hsDot = 'green'; }
    else if (hs === 'starting' || hs === 'unknown') { hsTxt = '启动中…'; hsDot = 'yellow'; }
    else { hsTxt = '启动失败'; showRetry = true; hsDot = 'red'; }
  }
  $('#svcd-hindsight').className = 'svc-dot ' + hsDot;
  $('#svc-hs-state').textContent = hsTxt;
  $('#svc-retry').style.display = showRetry ? '' : 'none';
}
function renderSvcNav() { updateSvcRows(); }
async function onStrataSwitch() {
  if (svcPending.strata) return; // 过渡中一律忽略(连点去抖)
  const st = svcState ? svcState.strata.state : 'unknown';
  if (st === 'up' || st === 'starting') {
    svcPending.strata = 'stopping'; updateSvcRows();
    const r = await api.svcStop('strata'); // 主进程:忙检查→确认框→级联停
    if (r && r.ok === false && r.reason === 'tasks') { toast('Strata 正在生成或有排队任务,请等它结束后再停'); svcPending.strata = false; }
    else if (r && r.ok === false && r.reason === 'canceled') svcPending.strata = false;
    else if (r && r.ok) toast('已停止');
    else { toast('停止失败'); svcPending.strata = false; }
  } else {
    svcPending.strata = 'starting'; updateSvcRows();
    if (!modelPop.cache) await refreshModelCache();
    if (modelPop.cache && !(modelPop.cache.configs || []).length) toast('未找到模型配置,按默认配置启动');
    toast('启动中,模型加载可能需要一两分钟…');
    try {
      const r = await api.svcStart('strata'); // sequence:strata 就绪后级联起 hindsight
      if (r && r.strata && r.strata.state === 'error') toast('启动失败,到 Strata 面板看日志');
      else if (r && r.strata && r.strata.state === 'down') toast('启动超时,再点一次重试');
    } finally {
      // 审查 C3:转移结束就解锁,不等轮询——error 态渲染层可能永远收不到(manager 不发事件),
      // 否则开关永久卡 busy,而 toast 还叫用户"再点一次"
      svcPending.strata = false; updateSvcRows();
    }
  }
  svcState = await api.svcGet(); updateSvcRows(); applySvcGate(); renderClashBar();
}
function onModelBtnClick() {
  const mb = $('#svc-model-btn');
  if (mb.classList.contains('disabled')) { // 引擎运行中:闪一下提示,不展开
    mb.classList.remove('flash'); void mb.offsetWidth; mb.classList.add('flash');
    setTimeout(() => mb.classList.remove('flash'), 700);
    return;
  }
  toggleModelPop();
}
// ---- 模型浮窗:扫 run config、拖动排序、点选;顺序/选中持久化在主进程 config.json ----
const modelPop = { open: false, cache: null }; // cache = 最近一次 models:get 结果
async function refreshModelCache() {
  try { modelPop.cache = await api.modelsGet(); } catch { modelPop.cache = null; }
  return modelPop.cache;
}
// 生效模型 id = 选中(有效)或排序后第一名(resolveActiveModel 同款语义,activeId 已由主进程算好)
function activeModelId() {
  const c = modelPop.cache;
  if (!c) return '';
  return c.activeId || (c.configs && c.configs.length ? c.configs[0].id : '');
}
function activeModelName() {
  const c = modelPop.cache, id = activeModelId();
  const m = c && Array.isArray(c.configs) && c.configs.find(x => x.id === id);
  return (m && (m.name || m.id)) || id || '';
}
function renderModelBtnText() {
  const el = $('#svc-model-txt');
  if (el) el.textContent = activeModelName() || '模型';
}
async function toggleModelPop() {
  modelPop.open = !modelPop.open;
  if (modelPop.open) { await refreshModelCache(); renderModelPop(); }
  else closeModelPop();
  renderModelBtnText();
}
function closeModelPop() {
  const p = $('#svc-pop');
  if (p) p.remove();
}
function renderModelPop() {
  if (!modelPop.open) return; // 审查 M2:点选/拖放的 await 窗口里被点外部关闭后,不让浮窗复活
  closeModelPop();
  const row = $('#svc-nav .svc-row[data-svc="strata"]');
  const c = modelPop.cache;
  if (!row || !c) return;
  const act = activeModelId();
  // 条目默认不可拖(点击=选中);长按 400ms 才武装 draggable 进入拖动(见 bindModelPopItems)
  // 样式对齐 clash 节点列表:单行紧凑,选中=行底色高亮;无标签/圆钮(用户 2026-12-28 要求)
  const items = (c.configs || []).map(m => `
    <div class="svc-pop-item${m.id === act ? ' selected' : ''}" draggable="false" data-id="${esc(m.id)}">
      <span class="svc-pop-grip">⠿</span>
      <span class="nm">${esc(m.name || m.id)}</span>
      ${m.ctx ? `<span class="ctx">ctx ${esc(m.ctx)}</span>` : ''}
    </div>`).join('');
  const pop = document.createElement('div');
  pop.id = 'svc-pop';
  pop.className = 'svc-pop';
  pop.innerHTML = `
    <div class="svc-pop-head"><span>选择模型</span><span class="hint">长按拖动排序 · 点选生效</span></div>
    <div class="svc-pop-list">${items || `<div class="svc-pop-empty">未找到模型配置(E:\\Strata\\install)</div>`}</div>
    <div class="svc-pop-foot">停止状态下修改;下次启动生效。顺序即优先级,未选中时用第一名。</div>`;
  row.appendChild(pop);
  bindModelPopItems();
}
// 长按拖动:条目默认 draggable=false(点击=选中,光标 pointer);mousedown 起 400ms
// 计时武装 draggable=true(光标 grabbing)后才允许 HTML5 拖拽。长按后不拖直接松手
// =取消(不触发选中);真正拖动由 dragstart/dragend 收尾。
let popDragActive = false;
function bindModelPopItems() {
  const pop = $('#svc-pop');
  if (!pop) return;
  let dragId = null, pressTimer = null;
  const resetArmed = el => {
    el.draggable = false; el._popArmed = false; el.classList.remove('grabbing');
  };
  pop.querySelectorAll('.svc-pop-item').forEach(el => {
    el.addEventListener('click', async () => {
      if (el._popArmed) { resetArmed(el); return; } // 长按过又松手:取消,不选中
      await api.modelsSet({ selected: el.dataset.id });
      await refreshModelCache(); renderModelPop(); renderModelBtnText();
    });
    el.addEventListener('mousedown', () => {
      if (pressTimer) clearTimeout(pressTimer);
      resetArmed(el);
      pressTimer = setTimeout(() => { el.draggable = true; el._popArmed = true; el.classList.add('grabbing'); }, 400);
    });
    el.addEventListener('mouseup', () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } });
    el.addEventListener('mouseleave', () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
      if (!popDragActive && !el._popArmed) resetArmed(el);
    });
    el.addEventListener('dragstart', e => {
      if (!el.draggable) { e.preventDefault(); return; } // 没长按到:不许拖
      el._popArmed = false; popDragActive = true; dragId = el.dataset.id; el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => {
      popDragActive = false; dragId = null; resetArmed(el); el.classList.remove('dragging');
    });
    el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('dragover'); });
    el.addEventListener('dragleave', () => el.classList.remove('dragover'));
    el.addEventListener('drop', async e => {
      e.preventDefault(); el.classList.remove('dragover');
      const toId = el.dataset.id;
      if (!dragId || dragId === toId) return;
      const ids = (modelPop.cache.configs || []).map(m => m.id);
      const from = ids.indexOf(dragId);
      ids.splice(ids.indexOf(toId), 0, ids.splice(from, 1)[0]);
      dragId = null;
      await api.modelsSet({ order: ids });
      await refreshModelCache(); renderModelPop(); renderModelBtnText();
    });
  });
}
// 点浮窗和模型按钮以外收起(按钮自身 stopPropagation,不会走到这)
document.addEventListener('click', e => {
  if (modelPop.open && !e.target.closest('#svc-pop, #svc-model-btn')) {
    modelPop.open = false; closeModelPop();
  }
});
async function onHindsightRetry() {
  toast('重新拉起 Hindsight…');
  await api.svcStart('hindsight');
  svcState = await api.svcGet(); updateSvcRows(); applySvcGate();
}

function applySvcGate() {
  const ready = svcReady();
  const reason = (svcState && svcState.gateReason) || '服务启动中';
  const btn = $('#btn-new');
  if (btn) { btn.disabled = !ready; btn.title = ready ? '' : reason; }
  document.querySelectorAll('.proj-chip').forEach(b => { b.disabled = !ready; b.title = ready ? '' : reason; });
  document.querySelectorAll('#tree .sess').forEach(el => el.classList.toggle('svc-blocked', !ready));
}

function syncStage() {
  const view = $('#svc-view');
  if (svcView) {
    view.classList.remove('hidden');
    $('#home').classList.add('hidden');
    $('#terms').classList.add('hidden');
    return;
  }
  view.classList.add('hidden');
  renderHome();
  $('#terms').classList.toggle('hidden', !tabs.get(activeId));
}

function openServiceView(which) {
  svcView = which;
  renderSvcNav();
  syncStage();
  svcVersionsCache = null; svcVersionsTried = false;
  removeTick('svcPoll');
  if (which) { svcPoll(); addTick('svcPoll', svcPoll, 2000); }
}

const fmtGB = b => (b / 1e9).toFixed(1);
const fmtClock = ts => { const t = new Date(ts * 1000); return [t.getHours(), t.getMinutes(), t.getSeconds()].map(n => String(n).padStart(0, '0')).join(':'); };
const svcTile = (label, value, sub) => `<div class="svc-tile"><div class="svc-tile-label">${label}</div><div class="svc-tile-value">${value}</div>${sub ? `<div class="svc-tile-sub">${sub}</div>` : ''}</div>`;

// Strata 更新区:检查按钮 + 结果卡片 + 更新按钮/进度。状态全来自主进程(d.update),轮询重绘不丢。
function strataUpdateHTML(u) {
  if (!u) return '';
  const busy = u.checking || u.updating;
  const head = `<div class="svc-head"><span class="svc-title">更新</span>
    <button class="btn btn-secondary" data-strata-check ${busy ? 'disabled' : ''}>${u.checking ? '检查中…' : '检查更新'}</button>
    ${u.check && !busy && strataHasUpdate(u.check) ? '<button class="btn btn-secondary" data-strata-run>立即更新</button>' : ''}</div>`;
  let body = '';
  if (u.checkError) body = `<div class="svc-log">${esc('检查失败:' + u.checkError)}</div>`;
  else if (u.check) {
    const eng = (u.check.shape_engines || []).map(e =>
      svcTile(esc(e.title || e.shape || '模型引擎'), esc(e.installed || '—'), e.status === 'current' ? '已是最新' : '可更新 → ' + esc(e.offered || ''))).join('');
    const c = u.check.control || {};
    const ctl = svcTile('Control', esc(c.installed || '—'), c.status === 'current' ? '已是最新' : c.status === 'available' ? '可更新 → ' + esc(c.offered || '') : esc(c.status || ''));
    body = `<div class="svc-grid">${eng}${ctl}</div>`;
  }
  if (u.updating) {
    // 进度来自主进程解析的 jsonl progress 事件;没有 progress 时显示阶段文案(停止/等租约/下载/校验)
    const p = u.progress;
    const pct = p && p.percent != null ? Math.max(0, Math.min(100, Math.round(p.percent))) : null;
    const mb = n => (n / 1e6).toFixed(1);
    const line = p
      ? `${p.label}${pct != null ? ' ' + pct + '%' : ''}${p.done != null && p.total != null ? ' ' + mb(p.done) + '/' + mb(p.total) + ' MB' : ''}${p.bps ? '  ' + mb(p.bps) + ' MB/s' : ''}`.trim() || u.stage || '更新中…'
      : (u.stage || '更新中…');
    body += `<div class="svc-sub">${esc(line)}</div>`;
    if (pct != null) body += `<div style="height:6px;background:#2a2a2e;border-radius:3px;overflow:hidden;margin:4px 0"><div style="height:100%;width:${pct}%;background:#4a9eff;border-radius:3px"></div></div>`;
  }
  if (u.result) body += `<div class="svc-sub">${u.result.ok ? '更新完成' : esc('更新失败:' + (u.result.error || ''))}</div>`;
  return head + body;
}
// 与 services.updateAvailable 同逻辑(渲染层不能 require 主进程模块)
const strataHasUpdate = c => !!(c.control && c.control.status === 'available') || (Array.isArray(c.shape_engines) && c.shape_engines.some(e => e && e.status !== 'current'));

function strataPanelHTML(d) {
  // 版本行纯本地读(versions 来自主进程,引擎版本 server 自报),feed 挂了也显示
  const v = d.versions || {};
  const engV = (d.metrics && d.metrics.engine && d.metrics.engine.version) || '';
  const ctlTxt = v.controlRunning && v.controlInstalled && v.controlRunning !== v.controlInstalled
    ? `Control ${v.controlRunning}→已装 ${v.controlInstalled}`
    : `Control ${v.controlInstalled || v.controlRunning || '—'}`;
  const verTxt = (engV || v.controlInstalled || v.controlRunning) ? `引擎 ${engV || '—'} · ${ctlTxt}` : '';
  // 版本行放在更新区下面(不占头部)
  const verDiv = verTxt ? `<div class="svc-sub" style="margin:2px 0 6px">${esc(verTxt)}</div>` : '';
  // 启停按钮已移除:侧边栏服务行的开关控制(确认框在主进程 svc:stop)
  const head = `<div class="svc-head"><span class="svc-title">Strata</span>
    <span class="svc-sub">${esc((d.metrics && d.metrics.engine && d.metrics.engine.model) || '')}</span></div>`;
  // 更新区只在 Windows 渲染;state 是全局会话状态(sessions:get 带回 platform)
  const upd = (state && state.platform === 'win32') ? strataUpdateHTML(d.update) : '';
  if (!d.metrics || d.metrics.error) return head + upd + verDiv + `<div class="svc-log">${esc((d.metrics && d.metrics.error) || '服务未运行')}</div>`;
  const m = d.metrics, live = m.live || {}, hw = m.hardware || {}, eng = m.engine || {};
  const stateDiv = `<div class="svc-sub">${esc(live.state || '')}${live.phase ? ' · ' + esc(live.phase) : ''}${live.queued ? ' · 排队 ' + live.queued : ''}</div>`;
  const grid = `<div class="svc-grid">
    ${svcTile('速度', live.tok_s != null ? live.tok_s.toFixed(0) + ' t/s' : '—', '均值 ' + (live.tok_s_mean != null ? live.tok_s_mean.toFixed(0) : '—'))}
    ${svcTile('GPU 负载', (hw.gpu_util != null ? hw.gpu_util : '—') + '%', esc((m.hardware_static && m.hardware_static.gpu_name) || ''))}
    ${svcTile('显存', fmtGB(hw.gpu_mem_used) + ' / ' + fmtGB(hw.gpu_mem_total) + ' GB', '')}
    ${svcTile('温度', (hw.gpu_temp != null ? hw.gpu_temp : '—') + ' °C', '')}
    ${svcTile('功耗', (hw.gpu_power != null ? Math.round(hw.gpu_power) : '—') + ' W', '上限 ' + Math.round(hw.gpu_power_limit || 0) + ' W')}
    ${svcTile('内存', fmtGB(hw.ram_used) + ' / ' + fmtGB(hw.ram_total) + ' GB', '')}
    ${svcTile('磁盘读', (hw.disk_read_mb != null ? hw.disk_read_mb.toFixed(1) : '—') + ' MB/s', '')}
    ${svcTile('VRAM 专家', (eng.expert_slots != null ? eng.expert_slots : '—') + ' / ' + (eng.experts || '—'), '')}
  </div>`;
  const reqs = Object.values(m.requests || {}).slice(0, 12);
  const table = reqs.length ? `<table class="svc-table"><thead><tr><th>时间</th><th>状态</th><th>Prompt</th><th>复用</th><th>输出</th><th>t/s</th><th>时长</th></tr></thead><tbody>
    ${reqs.map(r => `<tr><td>${fmtClock(r.time)}</td><td>${esc(r.finish || '')}</td><td>${r.prompt_tokens != null ? r.prompt_tokens : ''}</td><td>${r.reused != null ? r.reused : ''}</td><td>${r.output_tokens != null ? r.output_tokens : ''}</td><td>${r.decode_tok_s != null ? r.decode_tok_s.toFixed(1) : ''}</td><td>${r.duration_s != null ? r.duration_s.toFixed(1) + 's' : ''}</td></tr>`).join('')}
  </tbody></table>` : '';
  return head + upd + verDiv + stateDiv + grid + table + `<pre class="svc-log">${esc(d.log || '')}</pre>`;
}

// ISO 字符串相对时间:"刚刚/x 分钟前/x 小时前/x 天前";解析不了 → '—'
// (审查 C2:不能叫 relTime——顶部已有 relTime(ms) 收 epoch 毫秒,同名会互相覆盖)
function relTimeIso(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  return Math.floor(s / 86400) + ' 天前';
}
function fmtUptime(sec) {
  if (sec == null) return '—';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600);
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return h + ' 小时';
  return Math.max(1, Math.floor(sec / 60)) + ' 分钟';
}
function hindsightPanelHTML(d) {
  const head = `<div class="svc-head"><span class="svc-title">Hindsight</span><span class="svc-sub">记忆服务</span></div>`;
  if (!d.health || d.health.error) return head + `<div class="svc-log">${esc((d.health && d.health.error) || '服务未运行')}</div>`;
  const h = d.health;
  // 提取队列 = 各库 stats 的 pending/failed 之和;任何一库 stats 缺失就整格 '—'(优雅降级)
  const stats = Array.isArray(d.bankStats) ? d.bankStats : [];
  const okStats = stats.length > 0 && stats.every(x => x && !x.error);
  const pending = okStats ? stats.reduce((a, x) => a + (x.pending_operations || 0), 0) : null;
  const failed = okStats ? stats.reduce((a, x) => a + (x.failed_operations || 0), 0) : null;
  const grid = `<div class="svc-grid">
    ${svcTile('状态', h.status === 'healthy' ? '健康' : esc(h.status || ''), '数据库 ' + esc(h.database || ''))}
    ${svcTile('连接池占用', (h.db_pool_in_use != null ? h.db_pool_in_use : '—') + ' / ' + (h.db_pool_max || '—'), '空闲 ' + (h.db_pool_idle != null ? h.db_pool_idle : '—'))}
    ${svcTile('API 版本', esc((d.version && d.version.api_version) || '—'), '')}
    ${svcTile('运行时长', fmtUptime(d.uptime_s), d.uptime_s == null ? '收养实例或刚重启' : '本进程拉起以来')}
    ${svcTile('提取队列', pending == null ? '—' : pending + ' 排队', failed == null ? '' : '失败 ' + failed)}
  </div>`;
  const list = Array.isArray(d.banks) ? d.banks : (d.banks && Array.isArray(d.banks.banks) ? d.banks.banks : null);
  const banks = list && list.length
    ? `<div class="svc-sec">记忆库</div><table class="svc-table"><thead><tr><th>记忆库</th><th>记忆条数</th><th>文档</th><th>最近活动</th></tr></thead><tbody>${list.map((b, i) => {
        const st = stats[i] && !stats[i].error ? stats[i] : null;
        const facts = b.fact_count != null ? b.fact_count : (st && st.total_nodes != null ? st.total_nodes : '—');
        const docs = st && st.total_documents != null ? st.total_documents : '—';
        return `<tr><td>${esc(b.name || b.bank_id || b.id || b)}</td><td>${facts}</td><td>${docs}</td><td>${relTimeIso(b.last_write_at || b.last_document_at)}</td></tr>`;
      }).join('')}</tbody></table>`
    : '';
  // 最近会话:sessions 为 null(接口缺/失败)时整块不渲染
  let sess = '';
  if (d.sessions && Array.isArray(d.sessions.items)) {
    const rows = d.sessions.items.map(it =>
      `<tr><td>${esc(String(it.title || it.session_id || it.id || '—'))}</td><td>${relTimeIso(it.last_event_at || it.updated_at || it.created_at || '')}</td></tr>`).join('');
    sess = `<div class="svc-sec">最近会话(${esc(d.sessions.bank || '')})</div><table class="svc-table"><thead><tr><th>会话</th><th>更新</th></tr></thead><tbody>${rows || '<tr><td colspan="2">暂无会话</td></tr>'}</tbody></table>`;
  }
  return head + grid + banks + sess + `<pre class="svc-log">${esc(d.log || '')}</pre>`;
}

// ---- Clash 状态栏 + 管理面板(侧边栏,项目列表下方) ----
// 未启动 → 红点"Clash 服务未启动",点击启动(fork 新增 --lightweight 参数,冷启动直达轻量模式);
// 已启动 → 绿点显示当前主组节点+延迟(每5s读取),点击展开/收起管理面板。
// 面板:系统代理开关、代理模式、订阅切换(下拉)、节点切换、打开/停止 Verge。
// 系统代理与订阅切换走 fork 内嵌端点(/commands/*,旧构建 404 → 置灰降级);模式与节点切换走 mihomo 命名管道。
let clashMini = { group: null, node: null, delay: null, err: '' };
let clashProxies = null; // 最新 /proxies 的 data.proxies,状态栏与面板共用
const clashPS = {
  open: false, mode: null, sysproxyEnable: null, capable: null,
  subs: [], subCurrent: null, group: null,
  delayCache: {}, delayAt: 0, delaysRunning: false,
  sigSub: '', sigGroup: '', sigNodes: '',
};

// 主组启发式:名字含"节点选择"/"PROXY"的选择组优先,否则第一个 Selector 组
function pickMainGroup(proxies) {
  const groups = Object.entries(proxies || {}).filter(([, p]) => clashGroupTypes().includes(p.type));
  return (groups.find(([n]) => /节点选择|^PROXY$/i.test(n)) || groups.find(([n]) => /选择/.test(n)) || groups.find(([, p]) => p.type === 'Selector') || groups[0] || [null, null])[0];
}
function clashGroupTypes() { return ['Selector', 'URLTest', 'Fallback', 'LoadBalance']; }

async function refreshClashMini() {
  __perf.clashMini++;
  const st = (svcState && svcState.clash) || { state: 'unknown' };
  if (st.state !== 'up') {
    clashMini = { group: null, node: null, delay: null, err: '' };
    clashProxies = null;
    renderClashBar();
    if (clashPS.open) renderClashPanel();
    return;
  }
  try {
    const px = await api.clashApi('GET', '/proxies');
    if (!px.ok) { clashMini.err = px.error || ''; clashProxies = null; renderClashBar(); if (clashPS.open) refreshClashPanelLive(); return; }
    clashProxies = (px.data && px.data.proxies) || null;
    const gname = pickMainGroup(clashProxies);
    const g = gname && clashProxies[gname];
    const node = g && g.now;
    if (!node) { clashMini = { group: gname, node: null, delay: null, err: '' }; renderClashBar(); if (clashPS.open) refreshClashPanelLive(); return; }
    // 换组或换节点时清掉旧延迟
    if (clashMini.node !== node) clashMini.delay = null;
    clashMini.group = gname; clashMini.node = node;
    renderClashBar();
    // 面板不自行发起按需测试,只读 mihomo history;history 由 Verge 内置 Rust 后台任务维护
    // (启动/切订阅全量一轮 + 约每 5 分钟周期轮),无需打开 Verge 窗口(2026-12-23 起;
    // 旧注释"按需测试是 no-op"已被实测推翻:管道 delay 端点会真实写入 history)
    const d = await api.clashApi('GET', '/proxies/' + encodeURIComponent(node));
    const hist = d.ok && d.data && Array.isArray(d.data.history) ? d.data.history : null;
    const last = hist && hist.length ? hist[hist.length - 1] : null;
    // mihomo history 里 delay=0 表示测试失败/超时,不是真正的 0ms
    clashMini.delay = last && typeof last.delay === 'number' && last.delay > 0 ? last.delay : null;
    if (!d.ok) clashMini.err = d.error || '';
  } catch { clashMini.err = '连接失败'; }
  renderClashBar();
  if (clashPS.open) refreshClashPanelLive();
}

function renderClashBar() {
  const bar = $('#clash-bar');
  if (!bar) return;
  bar.classList.remove('hidden');
  const chev = '<span class="clash-chev">▾</span>';
  const st = (svcState && svcState.clash) || { state: 'unknown' };
  if (st.state !== 'up') {
    const label = st.state === 'starting' ? '启动中…' : 'Clash 服务未启动';
    bar.title = st.state === 'starting' ? '正在启动 Clash Verge…' : '点击启动 Clash Verge(轻量模式)';
    bar.innerHTML = `<span class="clash-dot ${st.state === 'starting' ? 'yellow' : 'red'}"></span><span class="clash-label">${esc(label)}</span>${chev}`;
    return;
  }
  const node = clashMini.node;
  const ms = clashMini.delay;
  const delayCls = ms == null ? 'bad' : ms < 200 ? 'ok' : ms <= 500 ? 'mid' : 'bad';
  const delayText = ms != null ? ms + 'ms' : (clashMini.err ? '超时' : '超时');
  // 圆点颜色跟随延迟:无延迟/超时→红,<500ms→黄,≤200ms→绿
  const dotCls = ms == null ? 'red' : ms <= 200 ? 'green' : 'yellow';
  bar.title = (clashMini.group ? `代理组:${clashMini.group}${clashMini.err ? ' · ' + clashMini.err : ''} · ` : '') + '点击展开管理面板';
  bar.innerHTML = `<span class="clash-dot ${dotCls}"></span><span class="clash-label">${esc(node || '—')}</span><span class="clash-delay ${delayCls}">${esc(delayText)}</span>${chev}`;
}

function setClashPanel(open) {
  clashPS.open = open;
  const p = $('#clash-panel'), bar = $('#clash-bar');
  if (!p || !bar) return;
  p.classList.toggle('hidden', !open);
  bar.classList.toggle('expanded', open);
  if (open) loadClashPanel();
}

$('#clash-bar').addEventListener('click', async () => {
  const st = (svcState && svcState.clash) || { state: 'unknown' };
  if (st.state !== 'up') {
    if (st.state === 'starting') return;
    toast('正在启动 Clash Verge(轻量模式)…');
    await api.svcStart('clash');
    svcState = await api.svcGet(); renderSvcNav(); applySvcGate(); renderClashBar();
    setClashPanel(true);
    return;
  }
  setClashPanel(!clashPS.open);
});

// ---------- 管理面板 ----------

async function loadClashPanel() {
  renderClashPanel();
  const [prof, panel] = await Promise.all([api.clashProfiles(), api.clashPanelState()]);
  if (prof && prof.ok) { clashPS.subs = prof.subs || []; clashPS.subCurrent = prof.current || null; }
  if (panel && panel.ok) { clashPS.sysproxyEnable = panel.sysproxyEnable; clashPS.capable = panel.capable; }
  const cfg = await api.clashApi('GET', '/configs');
  if (cfg.ok && cfg.data && cfg.data.mode) clashPS.mode = cfg.data.mode;
  if (!clashPS.open) return;
  renderClashPanel();
  refreshNodeDelays(true);
}

// 面板打开期间每 5s 跟随 refreshClashMini 调用:刷新模式,延迟数据超过 30s 才重测
async function refreshClashPanelLive() {
  const cfg = await api.clashApi('GET', '/configs');
  if (cfg.ok && cfg.data && cfg.data.mode) clashPS.mode = cfg.data.mode;
  renderClashPanel();
  if (Date.now() - clashPS.delayAt > 30000) refreshNodeDelays(false);
}

function nodeDelayHTML(name) {
  const c = clashPS.delayCache[name];
  const ms = c && typeof c.ms === 'number' && c.ms > 0 ? c.ms : null; // delay=0 → 超时,不算有效
  const cls = ms == null ? 'bad' : ms < 200 ? 'ok' : ms <= 500 ? 'mid' : 'bad';
  return `<span class="node-delay ${cls}">${ms != null ? ms + 'ms' : '超时'}</span>`;
}

function renderClashPanel() {
  const p = $('#clash-panel');
  if (!p || !clashPS.open) return;
  const up = ((svcState && svcState.clash) || {}).state === 'up';
  p.classList.toggle('disabled', !up);

  // 系统代理(旧构建 capable===false → 置灰)
  const sw = $('#sw-proxy');
  sw.classList.toggle('on', !!clashPS.sysproxyEnable);
  sw.title = clashPS.capable === false ? '当前 Verge 版本过旧,不支持切换系统代理'
    : clashPS.sysproxyEnable ? '已开启,点击关闭' : '已关闭,点击开启';

  // 代理模式
  document.querySelectorAll('#seg-mode button').forEach(b => b.classList.toggle('active', b.dataset.mode === clashPS.mode));

  // 订阅下拉(profiles.yaml 的 remote 项;签名变了才重建,避免打断用户操作)
  const subSel = $('#sub-select');
  const sigSub = clashPS.subs.map(s => s.uid + '|' + s.name).join(',') + '#' + clashPS.subCurrent;
  if (sigSub !== clashPS.sigSub) {
    clashPS.sigSub = sigSub;
    subSel.innerHTML = clashPS.subs.length
      ? clashPS.subs.map(s => `<option value="${esc(s.uid)}"${s.uid === clashPS.subCurrent ? ' selected' : ''}>${esc(s.name)}${s.uid === clashPS.subCurrent ? '(当前)' : ''}</option>`).join('')
      : '<option value="">未找到订阅</option>';
    subSel.disabled = !up;
  }
  $('#sub-count').textContent = clashPS.subs.length ? clashPS.subs.length + ' · 仅切换' : '';

  // 节点分组下拉
  const grpSel = $('#group-select');
  const groups = Object.entries(clashProxies || {}).filter(([, v]) => clashGroupTypes().includes(v.type));
  const curGroup = (clashPS.group && clashProxies && clashProxies[clashPS.group])
    ? clashPS.group : pickMainGroup(clashProxies || {});
  const sigGroup = curGroup + '|' + groups.map(([n]) => n).join(',');
  if (sigGroup !== clashPS.sigGroup) {
    clashPS.sigGroup = sigGroup;
    grpSel.innerHTML = groups.length
      ? groups.map(([n]) => `<option value="${esc(n)}"${n === curGroup ? ' selected' : ''}>${esc(n)}</option>`).join('')
      : '<option value="">暂无分组</option>';
    grpSel.disabled = !up;
  }

  // 节点列表(all 由 mihomo /proxies 顶层响应携带;签名含当前节点与延迟,变化才重建)
  // 按延迟从低到高自动排序,未测/超时排最后
  const list = $('#node-list');
  const g = curGroup && clashProxies ? clashProxies[curGroup] : null;
  const delayOf = n => { const c = clashPS.delayCache[n]; return c && typeof c.ms === 'number' ? c.ms : Infinity; };
  const nodes = (g && Array.isArray(g.all) ? g.all : []).slice().sort((a, b) => delayOf(a) - delayOf(b));
  const now = g && g.now;
  const sigNodes = curGroup + '|' + nodes.join(',') + '|' + (now || '') + '|' + nodes.map(n => (clashPS.delayCache[n] && clashPS.delayCache[n].ms) || '').join(',');
  if (sigNodes !== clashPS.sigNodes) {
    clashPS.sigNodes = sigNodes;
    list.innerHTML = nodes.length
      ? nodes.map(n => `<div class="node-item${n === now ? ' active' : ''}" data-node="${esc(n)}"><span class="node-radio"></span><span>${esc(n)}</span>${nodeDelayHTML(n)}</div>`).join('')
      : `<div class="cp-row" style="color:var(--text-4)">${up ? '暂无节点' : '等待 Clash 启动…'}</div>`;
  }
}

// 节点延迟:只读 mihomo history(由 Verge Rust 后台任务维护:启动/切订阅一轮 + 约每 5 分钟周期轮,
// 无需打开 Verge 窗口),30s 重读一轮并重新排序;6 并发。
// 覆盖全部成员、不做截断:活节点可能排在成员列表尾部(订阅池前段大面积失效时),
// 先截断会让活节点永远测不到、渲染成"超时"(本地管道 GET 很轻,全量轮转无压力)
async function refreshNodeDelays(force) {
  if (!clashPS.open || !clashProxies || clashPS.delaysRunning) return;
  const curGroup = (clashPS.group && clashProxies[clashPS.group]) ? clashPS.group : pickMainGroup(clashProxies);
  const g = curGroup && clashProxies[curGroup];
  const nodes = g && Array.isArray(g.all) ? g.all : [];
  if (!nodes.length) return;
  const now = Date.now();
  const todo = force ? nodes : nodes.filter(n => {
    const c = clashPS.delayCache[n];
    return !c || now - c.t > 30000;
  });
  if (!todo.length) return;
  clashPS.delayAt = now;
  clashPS.delaysRunning = true;
  let i = 0;
  async function worker() {
    while (i < todo.length) {
      const n = todo[i++];
      try {
        const d = await api.clashApi('GET', '/proxies/' + encodeURIComponent(n));
        const hist = d.ok && d.data && Array.isArray(d.data.history) ? d.data.history : null;
        const last = hist && hist.length ? hist[hist.length - 1] : null;
        clashPS.delayCache[n] = { ms: last && typeof last.delay === 'number' && last.delay > 0 ? last.delay : null, t: Date.now() };
      } catch { /* 保留旧值 */ }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(6, todo.length) }, worker));
  } finally {
    clashPS.delaysRunning = false;
    if (clashPS.open) renderClashPanel();
  }
}

// 系统代理开关
$('#sw-proxy').addEventListener('click', async () => {
  if (clashPS.capable === false) { toast('当前 Verge 版本过旧,不支持切换系统代理'); return; }
  const want = !clashPS.sysproxyEnable;
  const r = await api.clashSysproxy(want);
  if (r && r.ok) {
    toast(want ? '系统代理已开启' : '系统代理已关闭');
    const p = await api.clashPanelState(); // 以注册表为准回读真实状态
    if (p && p.ok) clashPS.sysproxyEnable = p.sysproxyEnable;
  } else {
    toast(r && r.status === 404 ? '切换失败(Verge 版本过旧)' : '切换失败:' + ((r && (r.error || r.status)) || '未知'));
  }
  renderClashPanel();
});

// 代理模式(规则/全局/直连)
$('#seg-mode').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-mode]');
  if (!btn) return;
  const mode = btn.dataset.mode;
  if (mode === clashPS.mode) return;
  const r = await api.clashApi('PATCH', '/configs', { mode });
  if (r && r.ok) { clashPS.mode = mode; toast('代理模式 → ' + btn.textContent); }
  else toast('切换失败:' + ((r && (r.error || r.status)) || '未知'));
  renderClashPanel();
});

// 订阅切换(fork /commands/profile;只切不增删)
$('#sub-select').addEventListener('change', async (e) => {
  const uid = e.target.value;
  if (!uid || uid === clashPS.subCurrent) return;
  const r = await api.clashSwitchProfile(uid);
  if (r && r.ok) {
    toast('订阅已切换,应用中…');
    clashPS.subCurrent = uid;
    clashPS.group = null; clashPS.delayCache = {};
    renderClashPanel();
    // verge 应用订阅需要一点时间,2s 后重拉状态与面板
    setTimeout(async () => { await refreshClashMini(); if (clashPS.open) await loadClashPanel(); }, 2000);
  } else {
    toast(r && r.status === 404 ? '切换失败(Verge 版本过旧)' : '切换失败:' + ((r && (r.error || r.status)) || '未知'));
    e.target.value = clashPS.subCurrent; // 失败回退:签名没变重建会跳过,手动还原选中项
    renderClashPanel();
  }
});

// 订阅更新(fork /commands/update,复用 verge 官方更新逻辑;旧构建 404 → 提示)
$('#btn-update-sub').addEventListener('click', async () => {
  const uid = clashPS.subCurrent || $('#sub-select').value || '';
  if (!uid) return;
  toast('订阅更新中…');
  const r = await api.clashUpdateProfile(uid);
  if (r && r.ok) {
    toast('订阅已更新');
    // verge 下载+应用需要一点时间,稍后重拉订阅列表与节点
    setTimeout(async () => { await refreshClashMini(); if (clashPS.open) await loadClashPanel(); }, 2500);
  } else {
    toast(r && r.status === 404 ? '更新失败(Verge 版本过旧)' : '更新失败:' + ((r && (r.error || r.body || r.status)) || '未知'));
  }
});

// 节点分组切换
$('#group-select').addEventListener('change', (e) => {
  clashPS.group = e.target.value || null;
  renderClashPanel();
  refreshNodeDelays(false);
});

// 节点切换(mihomo PUT /proxies/{group})
$('#node-list').addEventListener('click', async (e) => {
  const item = e.target.closest('.node-item');
  if (!item) return;
  const name = item.dataset.node;
  const gname = (clashPS.group && clashProxies && clashProxies[clashPS.group]) ? clashPS.group : pickMainGroup(clashProxies || {});
  const g = gname && clashProxies ? clashProxies[gname] : null;
  if (!g || g.now === name) return;
  const r = await api.clashApi('PUT', '/proxies/' + encodeURIComponent(gname), { name });
  if (r && r.ok) {
    toast('节点已切换 → ' + name);
    g.now = name; // 乐观更新,下一轮 5s 轮询会校准
    clashMini.node = name; clashMini.delay = null;
    clashPS.sigNodes = '';
    renderClashBar(); renderClashPanel();
  } else {
    toast('切换失败:' + ((r && (r.error || r.status)) || '未知'));
  }
});

// 打开 Verge 窗口(轻量模式下唤起主窗口)/ 未启动时先启动
$('#btn-open').addEventListener('click', async () => {
  const st = (svcState && svcState.clash) || { state: 'unknown' };
  if (st.state === 'up') { await api.clashOpen(); toast('已唤起 Verge 窗口'); }
  else if (st.state !== 'starting') {
    toast('正在启动 Clash Verge(轻量模式)…');
    await api.svcStart('clash');
    svcState = await api.svcGet(); renderSvcNav(); applySvcGate(); renderClashBar();
  }
});

// 停止 Verge(killImages,与侧边栏服务卡一致)
$('#btn-stop').addEventListener('click', async () => {
  const r = await api.svcStop('clash');
  toast(r && r.ok ? '已停止 Clash Verge' : '停止失败');
  svcState = await api.svcGet(); renderSvcNav(); applySvcGate(); renderClashBar(); renderClashPanel();
});

addTick('clashMini', refreshClashMini, 5000);

function bindSvcButtons() {
  // 面板启停按钮已移除(侧边栏开关接管),这里只剩更新区按钮
  document.querySelectorAll('[data-strata-check]').forEach(b => { b.onclick = async () => {
    const r = await api.strataUpdateCheck();
    if (r && !r.ok && r.reason === 'busy') toast('更新操作进行中,请稍候');
    // 成功/失败都由 2s 轮询把最新 d.update 渲染出来
  }; });
  document.querySelectorAll('[data-strata-run]').forEach(b => { b.onclick = async () => {
    toast('更新中…下载可能需要几分钟');
    const r = await api.strataUpdateRun();
    if (r && r.reason === 'canceled') return;
    if (r && !r.ok) toast('更新失败:' + (r.error || ''));
  }; });
}

let svcPollBusy = false, svcPollDirty = false; // 终审 Minor 2:首拉含 powershell 可能超 2s,防与节拍重入
async function svcPoll() {
  __perf.svcPoll++;
  const which = svcView;
  if (!which) return;
  if (svcPollBusy) { svcPollDirty = true; return; } // 切换面板时置脏,在跑的那轮结束后立即补一轮新面板
  svcPollBusy = true;
  try {
    const d = await api.svcDetail(which, svcVersionsTried ? undefined : { withVersions: true });
    if (svcView !== which) return;
    if (!svcVersionsTried) { svcVersionsTried = true; if (d) svcVersionsCache = d.versions || null; }
    else if (which === 'strata' && d) d.versions = svcVersionsCache;
    $('#svc-view').innerHTML = which === 'strata' ? strataPanelHTML(d) : hindsightPanelHTML(d);
    bindSvcButtons();
  } finally {
    svcPollBusy = false;
    if (svcPollDirty) { svcPollDirty = false; svcPoll(); }
  }
}

$('#svc-nav').addEventListener('click', e => {
  if (e.target.closest('.svc-model-btn, .switch, .svc-retry, .svc-pop')) return; // 开关/模型/重试/浮窗不切面板
  const row = e.target.closest('.svc-row');
  if (!row) return;
  const which = row.dataset.svc;
  openServiceView(svcView === which ? null : which);
});

renderSvcNav();
refreshModelCache().then(renderModelBtnText); // 模型按钮文字/浮窗数据启动即取一次
renderClashBar();
api.svcGet().then(s => { svcState = s; renderSvcNav(); applySvcGate(); renderClashBar(); });
api.onSvcStatus(s => { svcState = s; renderSvcNav(); applySvcGate(); renderClashBar(); });
