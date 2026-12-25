'use strict';
/* global $, esc, icon, api, state, toast, openPanel, closePanel, panel, baseNameOf, KIND_ICON, KIND_LABEL, tabs, activeId,
          openImagePreview, openMarkdownPreview, openCodePreview, openPdfPreview */
// ==========================================================================
// 速览窗：右侧面板顶部的一排标签，网页和文件都在这里看。
//  - 网页：用户标签 = 主进程 WebContentsView 内嵌渲染；agent 标签 = ego 窗口 attach（本期保留，计划③拆除）
//  - 文件：图片 / Markdown / 代码 / PDF，用现有的预览渲染
// 收起速览窗不会关掉标签；× 关普通标签、收起任务页（进后台角标）；右键菜单按标签身份判定：用户网页=交给 agent，挂接页=取消接管/彻底关闭，agent 页=彻底关闭。
// ==========================================================================

const ql = { items: [], activeId: null, seq: 0, covered: false, bg: [], bgOpen: false, ctxOpen: false };
let qlOpening = 0; // 正在等待 ego 开窗的标签数：认领自动激活要避开这段时间，否则会把刚开的标签顶掉藏起来
const qlDiag = m => api.qlDiag(m); // 诊断日志（E:\Workstation\99-temp\ql-diag.log）
const QL_MAX_WEB = 8;
const QL_RECENT_FILES = 5;
const QL_HOME = 'https://www.bing.com/';

const qlActive = () => ql.items.find(i => i.id === ql.activeId) || null;
const hostOf = url => { try { return new URL(url).host; } catch { return url; } };
const isWebTab = it => !!(it && it.view); // 用户网页标签：WebContentsView 内嵌（无 hwnd）
const isNative = it => it.kind === 'web' && !it.view; // agent/ego 标签：由 attach 的原生窗口显示
const qlTitle = it => it.kind === 'web' ? (it.taskName || it.title || hostOf(it.url)) : it.kind === 'start' ? '开始' : baseNameOf(it.r.path);
const qlIcon = it => it.kind === 'web' ? (it.agent ? 'bot' : 'globe') : it.kind === 'start' ? 'search' : (KIND_ICON[it.r.kind] || 'fileText');
const webSupported = () => state.platform === 'win32';

function qlRenderTabs() {
  const box = document.querySelector('#side-panel .pv-tabs');
  if (!box) return;
  // 标签行最前面的角标：有后台窗口（agent 开着、标签被隐藏）时才出现
  const bgEntry = ql.bg.length ? `<div class="pv-tab ql-bg-entry${ql.bgOpen ? ' active' : ''}" id="ql-bg-entry" title="有 ${ql.bg.length} 个后台窗口（agent 开着但标签已隐藏），点击展开">${icon('bot', 14)}<span class="pv-tab-text">后台</span><span class="ql-bg-badge">${ql.bg.length}</span></div>` : '';
  box.innerHTML = bgEntry + ql.items.map(it => {
    const tip = it.kind === 'web' ? `${qlTitle(it)}\n${it.url}` : it.kind === 'file' ? it.r.path : '';
    return `<div class="pv-tab${it.id === ql.activeId ? ' active' : ''}${it.agent ? ' agent' : ''}" data-ql="${it.id}" title="${esc(tip)}">
      ${icon(qlIcon(it), 14)}<span class="pv-tab-text">${esc(qlTitle(it))}</span>${it.loading ? '<span class="spin sm"></span>' : ''}
      <button class="pv-tab-x" data-qlx="${it.id}" title="${it.inTask ? '收起这个 agent 窗口（任务不会被关闭，可从最前面的后台角标找回并彻底关闭）' : '关闭这个标签'}">${icon('x', 12, 2)}</button>
    </div>`;
  }).join('');
  box.querySelector('.pv-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function qlActivate(it) {
  qlDiag('[activate] ' + (it && (it.hwnd || it.id)) + ' agent=' + !!(it && it.agent) + ' title=' + (it && qlTitle(it)));
  api.qlViewAnim({ action: 'cancel' }); // 切标签/重激活即停旧插值，防止动画覆盖新 bounds（审查 #1）
  for (const x of ql.items) {
    if (x === it) continue;
    if (isWebTab(x)) api.qlViewShow({ tabId: x.id, visible: false });
    else if (isNative(x) && x.hwnd) api.qlShow(x.hwnd, false);
  }
  ql.activeId = it.id;
  if (isWebTab(it)) qlShowView(it);
  else if (isNative(it)) qlShowNative(it);
  else if (it.kind === 'start') qlShowStart(it);
  else if (it.r.kind === 'image') openImagePreview(it.tab, it.r, it.text, it.row);
  else if (it.r.kind === 'markdown') openMarkdownPreview(it.r);
  else if (it.r.kind === 'code') openCodePreview(it.r);
  else if (it.r.kind === 'pdf') openPdfPreview(it.r);
  qlRenderTabs();
}

function qlCloseItem(it, force) { // force=true（右键「关闭」）：跳过「收起」分支，真销毁
  qlDiag('[close-item] ' + (it && it.hwnd) + ' force=' + !!force + ' agent=' + !!(it && it.agent) + ' title=' + (it && qlTitle(it)));
  // agent 任务页（inTask：agent-tab 或被 ctl-state 挂接的页）：× = 收起——隐藏 view +
  // 进后台列表，任务不杀；彻底关闭走后台浮层的「关闭」（ql:view-close）。用 inTask 而不用
  // it.agent 判定：接管期间 ownership 翻 user（it.agent=false）也仍是任务页，× 不得销毁。
  // 用户自己开的网页标签（无 inTask）才直接销毁。
  if (!force && isWebTab(it) && it.inTask) {
    api.qlViewShow({ tabId: it.id, visible: false });
    qlToBackgroundView(it); // 含 splice/激活接管/浮层刷新（与桥 tab.close 同一函数）
    return;
  }
  const idx = ql.items.indexOf(it);
  if (idx < 0) return;
  ql.items.splice(idx, 1);
  if (isWebTab(it)) api.qlViewClose({ tabId: it.id }); // 用户网页标签：直接销毁 view
  else if (it.kind === 'web' && it.hwnd) {
    if (it.agent && !force) qlToBackground(it); // agent 标签 ×：只隐藏窗口、进后台列表，不杀任务；force=真关闭（WM_CLOSE）
    else api.qlClose(it.hwnd);
  }
  if (ql.activeId === it.id) {
    const next = ql.items[Math.min(idx, ql.items.length - 1)];
    if (next) qlActivate(next);
    else { ql.activeId = null; closePanel(); }
  } else qlRenderTabs();
  qlRenderBgPop();
}

// ---------------- 后台窗口（agent 开着、标签被隐藏/淘汰的窗口） ----------------
// 变体 C：入口是标签行最前面的 🤖 角标（有后台窗口时才出现），点开是浮层列表，可恢复
function qlBgPop() {
  const bar = document.querySelector('#side-panel .pv-tabbar');
  if (!bar) return null;
  let pop = bar.querySelector('#ql-bg-pop');
  if (!pop) { pop = document.createElement('div'); pop.id = 'ql-bg-pop'; bar.appendChild(pop); }
  return pop;
}
const bgKey = b => String(b.hwnd != null ? b.hwnd : b.tabId); // 后台列表键：native=窗口号，view 标签=tabId（Task 6）
function qlToBackground(it) {
  qlDiag('[to-bg] ' + it.hwnd);
  if (it.hwnd) api.qlShow(it.hwnd, false);
  if (!ql.bg.some(b => String(b.hwnd) === String(it.hwnd))) {
    ql.bg.push({ hwnd: String(it.hwnd), title: qlTitle(it) });
  }
  ql.bgOpen = false;
}
function qlRenderBgPop() {
  const pop = qlBgPop();
  if (!pop) return;
  if (!ql.bgOpen || !ql.bg.length) { pop.classList.remove('open'); pop.innerHTML = ''; return; }
  pop.innerHTML = `<div class="ql-bg-head">后台窗口<span>agent 开着，只是收起了标签；任务不会被关闭</span></div>` +
    ql.bg.map(b => `<div class="ql-bg-item" data-qbr="${esc(bgKey(b))}" title="点击恢复：重新显示窗口并贴回面板">${icon('bot', 14)}<span class="pv-tab-text">${esc(b.title)}</span><span class="ql-bg-kill" data-qbkill="${esc(bgKey(b))}" title="彻底关闭这个窗口（agent 任务会结束）">关闭</span></div>`).join('');
  pop.classList.add('open');
  pop.querySelectorAll('[data-qbr]').forEach(el => { el.onclick = () => qlRestoreBg(el.dataset.qbr); });
  pop.querySelectorAll('[data-qbkill]').forEach(el => { el.onclick = e => { e.stopPropagation(); qlKillBg(el.dataset.qbkill); }; });
}
// 后台列表里的"彻底关闭"：WM_CLOSE 真关掉窗口（agent 任务会结束），和 × 的"只收起"语义分开
function qlKillBg(key) {
  const i = ql.bg.findIndex(b => bgKey(b) === String(key));
  if (i < 0) return;
  const b0 = ql.bg[i];
  if (b0.item) { // view 标签（agent 页）：彻底关闭走 ql:view-close（主进程同步控制面 + 删标签）
    ql.bg.splice(i, 1); qlRenderBgPop();
    api.qlViewClose({ tabId: b0.item.id });
    return;
  }
  // 只发 WM_CLOSE，等 gone 事件（窗口真死）才清列表：ego 对任务空间窗口会弹确认框，
  // 取消时窗口还活着，乐观删除会让后台列表"看起来已经关了"但窗口/任务状态不一致
  qlDiag('[kill-bg] ' + b0.hwnd);
  api.qlClose(b0.hwnd);
}
function qlRestoreBg(key) {
  const i = ql.bg.findIndex(b => bgKey(b) === String(key));
  if (i < 0) return;
  const b = ql.bg.splice(i, 1)[0];
  ql.bgOpen = false; qlBgCovered = null; // 激活接管显隐，cover 不用恢复旧窗口
  // view 标签（桥 tab.close 收进来的）：原 item 复原；native 窗口：新建标签指回窗口
  const it = b.item || { id: 'q' + (++ql.seq), kind: 'web', url: '', title: b.title, hwnd: String(b.hwnd), agent: true, loading: false };
  ql.items.push(it);
  qlRenderBgPop();
  qlActivate(it); // 窗口还嵌着、只是隐藏：激活即显示并贴回面板
}

// 桥 tab.close：view 标签收进后台列表（内存策略：view 不销毁，恢复即重新显示贴面板）
function qlToBackgroundView(it) {
  if (!ql.bg.some(b => b.tabId === it.id)) ql.bg.push({ tabId: it.id, title: qlTitle(it), item: it });
  const idx = ql.items.indexOf(it);
  if (idx >= 0) ql.items.splice(idx, 1);
  ql.bgOpen = false;
  if (ql.activeId === it.id) {
    const next = ql.items[Math.min(idx, ql.items.length - 1)];
    if (next) qlActivate(next); else { ql.activeId = null; closePanel(); }
  } else qlRenderTabs();
  qlRenderBgPop();
}
// 主进程已销毁 view（finish closeView / 彻底关闭）：渲染进程只移除标签，不再发关闭
function qlRemoveItem(it) {
  const idx = ql.items.indexOf(it);
  if (idx < 0) return;
  ql.items.splice(idx, 1);
  ql.bg = ql.bg.filter(b => b.tabId !== it.id);
  if (ql.activeId === it.id) {
    const next = ql.items[Math.min(idx, ql.items.length - 1)];
    if (next) qlActivate(next); else { ql.activeId = null; closePanel(); }
  } else qlRenderTabs();
  qlRenderBgPop();
}
// ---------------- 文件 ----------------
function qlOpenFile(tab, r, text, row) {
  let it = ql.items.find(i => i.kind === 'file' && i.r.path.toLowerCase() === r.path.toLowerCase());
  if (it) Object.assign(it, { r, tab: tab || it.tab, text, row });
  else {
    it = { id: 'q' + (++ql.seq), kind: 'file', r, tab, text, row };
    const act = qlActive();
    if (act && act.kind === 'start' && panel.open) ql.items.splice(ql.items.indexOf(act), 1, it); // 从开始页打开的：替换开始页
    else ql.items.push(it);
  }
  qlRememberFile(r);
  qlActivate(it);
}
// 图片预览里左右翻页后，更新当前标签
function qlFileShown(r) {
  const it = qlActive();
  if (it && it.kind === 'file' && it.r.kind === r.kind) { it.r = r; qlRenderTabs(); }
}
function qlRememberFile(r) {
  const list = [{ path: r.path, kind: r.kind }, ...(state.config.qlRecentFiles || []).filter(x => x.path.toLowerCase() !== r.path.toLowerCase())].slice(0, QL_RECENT_FILES);
  state.config.qlRecentFiles = list;
  api.setConfig({ qlRecentFiles: list });
}
// 打开一个路径（绝对路径；或相对当前会话目录的路径）
async function qlOpenPath(p) {
  p = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!p) return false;
  const t = tabs.get(activeId);
  const r = await api.fileResolve({ name: p, dirs: t && t.cwd ? [t.cwd] : [] });
  if (!r) return false;
  qlOpenFile(t || null, r, p, 0);
  return true;
}
const looksLikePath = v => /^[A-Za-z]:[\\/]/.test(v) || /^\\\\/.test(v) || (/[\\/]/.test(v) && /\.[A-Za-z0-9]{1,6}$/.test(v) && !/\s/.test(v) && !/^https?:/i.test(v));

// ---------------- 网页 ----------------
function qlOpenWeb(url, fromTabId) { // fromTabId：任务内页 window.open 出的新页 → main 继承任务注册（用户验收反馈）
  if (!webSupported()) { api.openExternal(url); return; }
  const same = ql.items.find(i => isWebTab(i) && i.url === url && !i.error);
  if (same) { qlActivate(same); return; }
  const it = { id: 'q' + (++ql.seq), kind: 'web', view: true, url, title: hostOf(url), agent: false, loading: true };
  const act = qlActive();
  if (act && act.kind === 'start' && panel.open) ql.items.splice(ql.items.indexOf(act), 1, it); // 开始页直接变成这个网页
  else ql.items.push(it);
  const webs = ql.items.filter(i => i.kind === 'web');
  // 超限：先淘汰用户自己开的网页标签；agent 标签最后淘汰，且淘汰也只是隐藏（进后台列表）
  if (webs.length > QL_MAX_WEB) qlCloseItem(webs.find(i => !i.agent) || webs[0]);
  qlRememberUrl(url);
  qlActivate(it);
  qlDiag('[openWeb-view] ' + url);
  api.qlViewOpen({ tabId: it.id, url, fromTabId }); // 加载结果经 view-loaded/view-failed 事件回来；等待期间被关则事件处理里补 qlViewClose
}
function qlRememberUrl(url) {
  const list = [url, ...(state.config.qlRecent || []).filter(u => u !== url)].slice(0, 5);
  state.config.qlRecent = list;
  api.setConfig({ qlRecent: list });
}

// ---------------- 网页的面板 ----------------
// 用户网页标签：外壳同 ego 版；内容区只是 .web-slot 占位，真正的画面是浮在 DOM 之上的 WebContentsView
function qlShowView(it) {
  const wasOpen = panel.open; // 只有"面板从关到开"才滑入；面板已开的标签切换不滑
  const ui = openPanel(it.kind, {
    onResize: qlPlace,
    onClose: () => { api.qlViewShow({ tabId: it.id, visible: false }); },
  });
  qlSyncPanelHead(it, ui);
  ui.actions.innerHTML = `
      <button class="pv-btn" data-w="back" title="后退">${icon('back', 16, 2)}</button>
      <button class="pv-btn" data-w="forward" title="前进">${icon('chevron', 16, 2)}</button>
      <button class="pv-btn" data-w="reload" title="刷新">${icon('refresh', 15)}</button>
      <span class="pv-sep"></span>
      <button class="pv-btn" data-w="copy" title="复制链接">${icon('copy', 15)}</button>`;
  ui.actions.onclick = e => {
    const b = e.target.closest('[data-w]');
    if (!b) return;
    const act = b.dataset.w;
    if (act === 'copy') { api.writeClipboard(it.url); toast('已复制链接'); return; }
    if (act === 'back') api.qlViewNav({ tabId: it.id, n: 1 });
    else if (act === 'forward') api.qlViewNav({ tabId: it.id, n: 2 });
    else if (act === 'reload') api.qlViewNav({ tabId: it.id, n: 3 });
  };
  ui.toolbar.innerHTML = '';
  const msg = it.loading ? `<div class="pv-miss"><span class="spin"></span>&nbsp; 正在内嵌打开…</div>`
    : it.error ? `<div class="pv-miss">${esc(it.error)}</div>` : '';
  ui.body.innerHTML = `<div class="web-slot">${msg}</div>`;
  qlObserveSlot();
  if (!ql.covered) {
    const r = wasOpen ? null : qlSlotRect();
    if (r) {
      api.qlViewAnim({ action: 'open', tabId: it.id, from: { x: r.x + 14, y: r.y, width: r.width, height: r.height }, to: r });
      // 双保险：动画结束（220ms）后按当前槽位再同步一次，动画期间的任何覆盖都被纠正（审查 #1）
      setTimeout(() => { const cur = qlActive(); if (cur && cur.id === it.id && panel.open) qlSyncBounds(cur); }, 260);
    } else qlPlace();
    api.qlViewShow({ tabId: it.id, visible: true });
  }
}
function qlSyncPanelHead(it, ui) {
  const n = (ui && ui.name) || document.querySelector('#side-panel .pv-name');
  const m = (ui && ui.meta) || document.querySelector('#side-panel .pv-meta');
  if (n) { n.textContent = qlTitle(it); n.title = it.url; }
  if (m) m.textContent = hostOf(it.url);
}
function qlShowNative(it) {
  qlDiag('[show-native] ' + it.hwnd + ' covered=' + ql.covered + ' active=' + (ql.activeId === it.id));
  const ui = openPanel(it.kind, {
    onResize: qlPlace,
    onClose: () => { if (it.hwnd) api.qlShow(it.hwnd, false); },
  });
  ui.name.textContent = qlTitle(it);
  ui.name.title = it.url;
  ui.meta.textContent = hostOf(it.url);
  {
    ui.actions.innerHTML = `
      <button class="pv-btn" data-w="back" title="后退">${icon('back', 16, 2)}</button>
      <button class="pv-btn" data-w="forward" title="前进">${icon('chevron', 16, 2)}</button>
      <button class="pv-btn" data-w="reload" title="刷新">${icon('refresh', 15)}</button>
      <span class="pv-sep"></span>
      <button class="pv-btn" data-w="copy" title="复制链接">${icon('copy', 15)}</button>`;
  }
  ui.actions.onclick = e => {
    const b = e.target.closest('[data-w]');
    if (!b) return;
    const act = b.dataset.w;
    if (act === 'copy') { api.writeClipboard(it.url); toast('已复制链接'); return; }
    if (!it.hwnd) return;
    if (act === 'back') api.qlNav(it.hwnd, 1);
    else if (act === 'forward') api.qlNav(it.hwnd, 2);
    else if (act === 'reload') api.qlNav(it.hwnd, 3);
  };
  ui.toolbar.innerHTML = '';
  const msg = it.loading ? `<div class="pv-miss"><span class="spin"></span>&nbsp; 正在用 ego 打开…</div>`
    : it.error ? `<div class="pv-miss">${esc(it.error)}</div>` : '';
  ui.body.innerHTML = `<div class="web-slot">${msg}</div>`;
  if (it.hwnd && !ql.covered) { qlPlace(); api.qlShow(it.hwnd, true); }
}

// 把当前网页内容区矩形同步给主进程：view 标签送槽位 rect，ego 标签送离边距离（之后各自通道自己跟）
function qlPlace() {
  const it = qlActive();
  if (!it || !panel.open) return;
  if (isWebTab(it)) { qlSyncBounds(it); return; }
  if (!isNative(it) || !it.hwnd) return;
  const slot = document.querySelector('#side-panel .web-slot');
  if (!slot) return;
  const r = slot.getBoundingClientRect();
  api.qlAnchor(it.hwnd, { right: innerWidth - r.right, top: r.top, bottom: innerHeight - r.bottom, width: r.width });
}
// 活动 view 标签的 bounds = 当前槽位 rect；0 尺寸（面板收起/未布局）不发，view 保持原 bounds
let qlLastBoundsLog = '';
function qlSyncBounds(it) {
  const slot = document.querySelector('#side-panel .web-slot');
  if (!slot) return;
  const r = slot.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
  const s = JSON.stringify(rect);
  if (s !== qlLastBoundsLog) { qlLastBoundsLog = s; qlDiag('[bounds] ' + s); } // 诊断：拖宽错位排查
  api.qlViewBounds({ tabId: it.id, rect });
}
// 槽位布局矩形：临时去掉 #side-panel 的 animation，避开 panel-in/panel-out 的 translateX(14px) 对 getBoundingClientRect 的干扰
function qlSlotRect() {
  const el = $('#side-panel');
  const slot = el.querySelector('.web-slot');
  if (!slot) return null;
  const prev = el.style.animation;
  el.style.animation = 'none';
  const r = slot.getBoundingClientRect();
  el.style.animation = prev;
  if (!r.width || !r.height) return null;
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
let qlSlotRO = null;
function qlObserveSlot() {
  const slot = document.querySelector('#side-panel .web-slot');
  if (!slot) return;
  if (qlSlotRO) { try { qlSlotRO.disconnect(); } catch { } }
  qlSlotRO = new ResizeObserver(() => { const it = qlActive(); if (it && isWebTab(it)) qlSyncBounds(it); });
  qlSlotRO.observe(slot);
}
// 拖宽兜底：拖动中按帧强制同步 bounds（ResizeObserver 之外的保险），松手再强制一次并记诊断日志
let qlDragSyncQueued = false, qlDragActive = false;
window.addEventListener('mousemove', () => {
  const dragging = !!document.querySelector('#panel-resizer.dragging');
  if (dragging) qlDragActive = true;
  if (!dragging || qlDragSyncQueued) return;
  qlDragSyncQueued = true;
  requestAnimationFrame(() => {
    qlDragSyncQueued = false;
    const it = qlActive();
    if (it && isWebTab(it) && panel.open) qlSyncBounds(it);
  });
});
window.addEventListener('mouseup', () => {
  if (!qlDragActive) return;
  qlDragActive = false;
  const it = qlActive();
  qlDiag('[bounds-force] drag-end active=' + (it ? it.id + (it.view ? ':view' : ':other') : 'null') + ' panel=' + panel.open);
  if (it && isWebTab(it) && panel.open) {
    qlSyncBounds(it);
    const r = qlSlotRect();
    if (r) qlDiag('[bounds-force] rect=' + JSON.stringify(r));
  }
});
// 拖宽开始：停旧插值（审查 #1）；窗口大小变化：强制重同步——窗口变宽时槽位只有 x 移动、
// 尺寸不变，ResizeObserver 不触发（审查 #2）
document.querySelector('#panel-resizer')?.addEventListener('mousedown', () => api.qlViewAnim({ action: 'cancel' }));
window.addEventListener('resize', () => { const it = qlActive(); if (it && isWebTab(it) && panel.open) qlPlace(); });

// ---------------- 开始页：浏览器 / 最近文件 / 粘贴路径 / 工作空间 ----------------
function qlNewStart() {
  let it = ql.items.find(i => i.kind === 'start');
  if (!it) { it = { id: 'q' + (++ql.seq), kind: 'start' }; ql.items.push(it); }
  qlActivate(it);
}
async function qlShowStart(it) {
  const ui = openPanel('start', {});
  ui.name.textContent = '速览窗';
  ui.meta.textContent = '看网页、看文件';
  ui.actions.innerHTML = '';
  ui.toolbar.innerHTML = '';
  const files = state.config.qlRecentFiles || [];
  const urls = state.config.qlRecent || [];
  const item = (attr, val, ic, label, sub) => `<button class="ql-recent-item" ${attr}="${esc(val)}" title="${esc(val)}">${icon(ic, 14)}<span>${esc(label)}</span>${sub ? `<em>${esc(sub)}</em>` : ''}</button>`;
  ui.body.innerHTML = `<div class="ql-start">
    <div class="ql-start-title">${icon('panelRight', 22)}<span>速览窗</span></div>
    <input class="text-input ql-input" placeholder="输入网址、搜索内容，或粘贴文件路径" spellcheck="false">
    <div class="ql-actions">
      ${webSupported() ? `<button class="btn btn-secondary" data-start="browser">${icon('globe', 15)}打开浏览器</button>` : ''}
    </div>
    <div class="ql-section"><div class="ql-recent-head">最近打开的文件</div>
      <div class="ql-recent">${files.length ? files.map(f => item('data-file', f.path, KIND_ICON[f.kind] || 'fileText', baseNameOf(f.path), KIND_LABEL[f.kind] || '')).join('') : '<div class="ql-empty">还没有。在会话里点文件名，或者把文件路径粘贴到上面的输入框</div>'}</div></div>
    ${urls.length ? `<div class="ql-section"><div class="ql-recent-head">最近打开的网页</div><div class="ql-recent">${urls.map(u => item('data-url', u, 'globe', u.replace(/^https?:\/\//, ''), '')).join('')}</div></div>` : ''}
  </div>`;
  const inp = ui.body.querySelector('.ql-input');
  setTimeout(() => inp.focus(), 50);
  const go = async v => {
    v = v.trim();
    if (!v) return;
    if (looksLikePath(v.replace(/^["']|["']$/g, ''))) {
      if (await qlOpenPath(v)) return;
      toast('打不开这个路径：文件不存在，或者不是能预览的类型');
      return;
    }
    const url = /^https?:\/\//i.test(v) ? v : (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(v) ? 'https://' + v : 'https://www.bing.com/search?q=' + encodeURIComponent(v));
    qlOpenWeb(url);
  };
  inp.onkeydown = e => { if (e.key === 'Enter') go(inp.value); };
  // 粘贴的是现成的文件路径：直接打开
  inp.addEventListener('paste', e => {
    const text = (e.clipboardData && e.clipboardData.getData('text') || '').trim();
    if (text && !text.includes('\n') && looksLikePath(text.replace(/^["']|["']$/g, ''))) {
      e.preventDefault();
      inp.value = text;
      qlOpenPath(text).then(ok => { if (!ok) toast('打不开这个路径：文件不存在，或者不是能预览的类型'); });
    }
  });
  ui.body.querySelector('[data-start="browser"]')?.addEventListener('click', () => qlOpenWeb(QL_HOME));
  ui.body.querySelectorAll('[data-file]').forEach(b => {
    b.onclick = async () => { if (!(await qlOpenPath(b.dataset.file))) toast('这个文件已经不在了'); };
  });
  ui.body.querySelectorAll('[data-url]').forEach(b => { b.onclick = () => qlOpenWeb(b.dataset.url); });
}

// ---------------- 事件 ----------------
document.querySelector('#side-panel').addEventListener('click', e => {
  const bgE = e.target.closest('#ql-bg-entry');
  if (bgE) { e.stopPropagation(); ql.bgOpen = !ql.bgOpen; qlDiag('[bg-click] bgOpen=' + ql.bgOpen + ' len=' + ql.bg.length); qlRenderTabs(); qlRenderBgPop(); qlBgCover(); return; }
  const x = e.target.closest('[data-qlx]');
  if (x) { e.stopPropagation(); const it = ql.items.find(i => i.id === x.dataset.qlx); if (it) qlCloseItem(it); return; }
  const t = e.target.closest('[data-ql]');
  if (t) { const it = ql.items.find(i => i.id === t.dataset.ql); if (it && it.id !== ql.activeId) qlActivate(it); }
});
document.querySelector('#side-panel').addEventListener('auxclick', e => {
  const t = e.target.closest('[data-ql]');
  if (t && e.button === 1) { const it = ql.items.find(i => i.id === t.dataset.ql); if (it) qlCloseItem(it); }
});

// ---------------- 标签右键菜单（用户验收①②③） ----------------
// 菜单项按标签身份判定（避免与 × 重复）：
//  - 用户打开的网页（未挂接）：[交给 agent]（× 已负责关闭）
//  - 挂接页（origin=user，交给过 agent 的用户页）：[取消接管][彻底关闭]（取消接管 = 脱离任务交还普通标签，任务其余页不受影响）
//  - agent 页（任务页，origin=agent）/原生 agent 窗口：[彻底关闭]（× 只是收起；真销毁走菜单）
//  - 其余标签（用户原生窗口/文件/起始页）：无菜单（× 已负责关闭）
const QL_CTX = {
  handover: { label: '交给 agent', icon: 'bot', title: '把这页交给 agent 操作（无存活任务时自动建任务）' },
  unhandover: { label: '取消接管', icon: 'globe', title: '把这页从任务中脱离，恢复为你自己打开的普通标签；任务其余页不受影响' },
  destroy: { label: '彻底关闭', icon: 'x', danger: true, title: '真销毁：直接关掉网页进程/窗口；任务中的页会被移出任务' },
};
function qlCtxItemsFor(it) {
  if (isWebTab(it)) {
    if (!it.inTask) return ['handover'];
    return it.origin === 'user' ? ['unhandover', 'destroy'] : ['destroy'];
  }
  if (isNative(it) && it.agent) return ['destroy'];
  return [];
}
let qlCtxItem = null;
function qlCtxMenuShow(it, acts, x, y) {
  qlCtxItem = it;
  let m = document.querySelector('#ql-ctx-menu');
  if (!m) { m = document.createElement('div'); m.id = 'ql-ctx-menu'; document.body.appendChild(m); }
  m.innerHTML = acts.map(a => {
    const d = QL_CTX[a];
    return `<div class="ql-ctx-item${d.danger ? ' danger' : ''}" data-qlctx="${a}" title="${d.title}">${icon(d.icon, 14)}<span>${d.label}</span></div>`; // title 全是 QL_CTX 静态常量，无转义需求
  }).join('');
  m.style.display = 'block';
  const r = m.getBoundingClientRect(); // 先显示再量尺寸，防溢出视口右/下缘
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  m.querySelectorAll('[data-qlctx]').forEach(el => {
    el.onclick = e => {
      e.stopPropagation();
      const act = el.dataset.qlctx; const it0 = qlCtxItem;
      qlCtxMenuHide();
      if (act === 'handover') qlCtxHandover(it0);
      else if (act === 'unhandover') qlCtxUnhandover(it0);
      else qlCtxDestroy(it0);
    };
  });
  ql.ctxOpen = true; qlBgCover(); // 网页 view 是原生 child window 永远盖 DOM：开菜单期间先藏活动覆盖窗（同后台浮层）
}
function qlCtxMenuHide() {
  qlCtxItem = null;
  const m = document.querySelector('#ql-ctx-menu'); if (m) m.style.display = 'none';
  if (ql.ctxOpen) { ql.ctxOpen = false; qlBgCover(); }
}
async function qlCtxHandover(it) {
  if (!it) return;
  const r = await api.qlTabHandover({ tabId: it.id, name: qlTitle(it) || '手动挂接' }); // 无存活任务 → main 自动建任务（名字=页面标题）
  if (!r || r.ok !== true) toast((r && r.error) || '交给 agent 失败');
  // 成功：main 推 ctl-state（taskName+show:true）→ 本标签置 inTask+agent 样式，页面遮罩/底条随之出现
}
async function qlCtxUnhandover(it) {
  if (!it) return;
  const r = await api.qlTabUnhandover({ tabId: it.id });
  if (!r || r.ok !== true) toast((r && r.error) || '取消接管失败');
  // 成功：ctl-state show:false → 标签回普通样式，页面遮罩/底条拆除
}
function qlCtxDestroy(it) {
  if (!it) return;
  // 在后台列表里的一并移除（真销毁，不留幽灵条目）
  const k = String(it.hwnd != null ? it.hwnd : it.id);
  const bi = ql.bg.findIndex(b => bgKey(b) === k);
  if (bi >= 0) { ql.bg.splice(bi, 1); qlRenderBgPop(); }
  qlCloseItem(it, true); // force：跳过收起分支，真销毁
}
document.addEventListener('contextmenu', e => {
  const t = e.target.closest('#side-panel [data-ql]');
  if (!t) { qlCtxMenuHide(); return; } // 右键别处：收菜单、不拦默认行为
  const it = ql.items.find(i => String(i.id) === t.dataset.ql);
  const acts = it ? qlCtxItemsFor(it) : [];
  if (!acts.length) { qlCtxMenuHide(); return; } // 无可执行动作（文件标签等）：不拦截，保留默认行为
  e.preventDefault();
  qlCtxMenuShow(it, acts, e.clientX, e.clientY);
}, true);
document.addEventListener('click', e => { if (qlCtxItem && !e.target.closest('#ql-ctx-menu')) qlCtxMenuHide(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && qlCtxItem) qlCtxMenuHide(); });
const syncToggle = () => $('#btn-ego').classList.toggle('on', panel.open);
panel.onOpened = () => { qlRenderTabs(); requestAnimationFrame(syncToggle); };
panel.onNew = qlNewStart;
// 关闭动画：有活动 view 标签才退场。网页无 alpha 不能渐隐——只滑 14px 肉眼看不出移动，
// 面板淡出后网页还亮着才消失很突兀；所以让网页滑出窗口右缘（真"滑走"），面板框照常淡出+14px。
panel.onCloseAnim = () => {
  const it = qlActive();
  if (!it || !isWebTab(it)) return null;
  const r = qlSlotRect();
  if (!r) return null;
  return { action: 'close', tabId: it.id, from: r, to: { x: innerWidth, y: r.y, width: r.width, height: r.height } };
};
panel.onClosed = () => { ql.bgOpen = false; qlCtxMenuHide(); for (const x of ql.items) { if (isWebTab(x)) api.qlViewShow({ tabId: x.id, visible: false }); else if (isNative(x) && x.hwnd) api.qlShow(x.hwnd, false); } syncToggle(); };
// 后台浮层在标签栏正下方 = 网页覆盖窗的区域：view / 原生窗口都永远盖在 DOM 上面，浮层开着时
// 先把活动覆盖窗藏起来（和模态框的 covered 逻辑同款），否则浮层"开了也看不见"
let qlBgCovered = null;
function qlBgCover() {
  const it = qlActive();
  const key = it && (isWebTab(it) ? 'v:' + it.id : isNative(it) && it.hwnd ? 'h:' + it.hwnd : null);
  if ((ql.bgOpen || ql.ctxOpen) && key) { // 后台浮层与右键菜单共用遮盖机制（菜单也被网页 view 盖 → 验收反馈②）
    if (qlBgCovered !== key) {
      if (isWebTab(it)) api.qlViewShow({ tabId: it.id, visible: false });
      else api.qlShow(it.hwnd, false);
      qlBgCovered = key;
    }
  } else if (qlBgCovered) {
    const h = qlBgCovered; qlBgCovered = null;
    if (panel.open && !ql.covered && it && key === h) {
      qlPlace();
      if (isWebTab(it)) api.qlViewShow({ tabId: it.id, visible: true });
      else api.qlShow(it.hwnd, true);
    }
  }
}
// 点浮层和角标以外的地方：收起后台窗口浮层
document.addEventListener('click', e => {
  if (!ql.bgOpen) return;
  if (e.target.closest('#ql-bg-pop') || e.target.closest('#ql-bg-entry')) return;
  ql.bgOpen = false; qlRenderTabs(); qlRenderBgPop(); qlBgCover();
}, true);

api.onQlEvent(ev => {
  if (ev.type === 'view-open-url') {
    // 网页里 window.open / 右键"打开链接"：在速览窗开新标签，不弹独立窗口（带来源页 → 任务内继承）
    const u = String(ev.url || '');
    if (/^https?:\/\//i.test(u)) qlOpenWeb(u, ev.tabId);
  } else if (ev.type === 'view-loaded') {
    const it = ql.items.find(i => i.id === ev.tabId);
    if (!it) { api.qlViewClose({ tabId: ev.tabId }); return; } // 等待期间标签被关了：补关 view
    const hadError = !!it.error;
    it.loading = false; it.url = ev.url || it.url; if (ev.title) it.title = ev.title; it.error = null;
    qlRenderTabs();
    if (ql.activeId === it.id && panel.open) { if (hadError) qlShowView(it); else qlSyncPanelHead(it); }
  } else if (ev.type === 'view-failed') {
    const it = ql.items.find(i => i.id === ev.tabId);
    if (!it) return;
    it.loading = false; it.error = '页面加载失败：' + hostOf(ev.url || it.url);
    qlRenderTabs();
    if (ql.activeId === it.id && panel.open) qlShowView(it);
  } else if (ev.type === 'view-nav') {
    const it = ql.items.find(i => i.id === ev.tabId);
    if (!it) return;
    it.url = ev.url;
    qlRenderTabs();
    if (ql.activeId === it.id && panel.open) qlSyncPanelHead(it);
  } else if (ev.type === 'view-gone') {
    const it = ql.items.find(i => i.id === ev.tabId);
    if (!it) return;
    it.error = '页面进程崩溃了，关掉这个标签再重新打开';
    qlRenderTabs();
    if (ql.activeId === it.id && panel.open) qlShowView(it);
  } else if (ev.type === 'agent-tab') {
    // 桥 tab.open：agent 页 = 隐藏 view 标签（标题显示任务名）；不进 active、不抢面板
    if (ql.items.some(i => i.id === ev.tabId)) return;
    const it = { id: ev.tabId, kind: 'web', view: true, url: ev.url, title: '', agent: true, origin: 'agent', taskName: ev.taskName || '', inTask: true, loading: true };
    ql.items.push(it);
    qlRenderTabs();
  } else if (ev.type === 'tab-removed') {
    const it = ql.items.find(i => i.id === ev.tabId);
    if (it) qlRemoveItem(it);
  } else if (ev.type === 'tab-hidden') {
    const it = ql.items.find(i => i.id === ev.tabId);
    if (it) qlToBackgroundView(it);
  } else if (ev.type === 'ctl-state') {
    // ownership 变化：用户页被翻转 → 加 bot 图标（任务名/标题不动）；释放 → 回用户态
    const it = ql.items.find(i => i.id === ev.tabId);
    if (!it) return;
    // inTask：任务页标记（× = 收起）。任务结束（show:false）后保留页回普通标签，× 直接关闭
    if (ev.show === false) it.inTask = false;
    else if (ev.taskName) it.inTask = true;
    if (ev.origin) it.origin = ev.origin; // agent 页/挂接页：决定右键菜单项（用户验收反馈①②）
    // 任务页恒显 agent 样式（用户验收①）：接管期间 ownership=user 也不得变回普通样式，避免与用户标签混淆
    it.agent = it.inTask ? true : ev.ownership === 'agent';
    qlRenderTabs();
  } else if (ev.type === 'title') {
    const it = ql.items.find(i => i.hwnd === ev.hwnd);
    if (it && ev.title) {
      it.title = String(ev.title).replace(/\s*-\s*ego$/, '');
      qlRenderTabs();
      if (it.id === ql.activeId && isNative(it)) { const n = document.querySelector('#side-panel .pv-name'); if (n) n.textContent = qlTitle(it); }
    }
  } else if (ev.type === 'adopted') {
    // watcher 认领回来的窗口：按主进程的判级结果打 agent 标记（弹窗/自开窗口=用户标签，任务空间=agent 标签）。
    // 面板开着就直接激活显示（围观/接管都方便），面板收起时先藏起来，开面板时再显示
    if (ql.items.some(i => String(i.hwnd) === String(ev.hwnd))) return;
    // ego 一次导航有时会开两个窗口（一个可见一个隐藏）：标题相同的只留一个标签。
    // 注意不能只匹配 agent 标签——弹窗第一个被认领的往往是可见的（用户标签），第二个隐藏的重复窗口靠这条忽略
    const dup = ql.items.find(i => i.title === ev.title) || ql.bg.find(b => b.title === ev.title);
    if (dup) {
      // 新来的窗口是可见的（在渲染页面）而标签指着藏着的窗口：把标签迁到活窗口上
      if (ev.visible) {
        if (dup.hwnd) api.qlShow(dup.hwnd, false);
        dup.hwnd = String(ev.hwnd);
        if (ql.items.includes(dup) && ql.activeId === dup.id) { qlPlace(); api.qlShow(dup.hwnd, true); }
      }
      return;
    }
    ql.bg = ql.bg.filter(b => String(b.hwnd) !== String(ev.hwnd));
    qlDiag('[adopted] ' + ev.hwnd + ' [' + ev.title + '] agent=' + !!ev.agent + ' visible=' + !!ev.visible + ' panel=' + panel.open + ' opening=' + qlOpening);
    const it = { id: 'q' + (++ql.seq), kind: 'web', url: '', title: ev.title || 'agent 任务', hwnd: String(ev.hwnd), agent: !!ev.agent, loading: false };
    ql.items.push(it);
    // 面板开着就直接激活显示（围观/接管）；但有网页正在打开时别抢 activeId——
    // 抢了会让刚开的标签发现自己不是 active 而把自己藏起来（竞态）
    if (panel.open && !qlOpening) qlActivate(it);
    else api.qlShow(ev.hwnd, false);
    qlRenderTabs();
  } else if (ev.type === 'gone') {
    ql.bg = ql.bg.filter(b => String(b.hwnd) !== String(ev.hwnd)); // 窗口没了，后台列表同步清掉
    if (!ql.bg.length) ql.bgOpen = false;
    qlRenderTabs(); qlRenderBgPop(); qlBgCover();
    const it = ql.items.find(i => String(i.hwnd) === String(ev.hwnd));
    if (it) {
      it.hwnd = null;
      if (it.agent) it.agent = false; // 窗口被 ego 销毁（任务完成等）：直接移除标签，不进后台列表
      qlCloseItem(it);
    }
  } else if (ev.type === 'helper-exit') {
    for (const it of ql.items.filter(isNative)) { it.hwnd = null; it.loading = false; it.error = '助手进程退出了，关掉这个标签再重新打开'; }
    if (qlActive() && isNative(qlActive()) && panel.open) qlShowNative(qlActive());
    qlRenderTabs();
  }
});
// 网页里 window.open 出来的链接（主进程转过来的）
api.onQlOpenUrl(url => qlOpenWeb(url));

// 原生窗口会盖住菜单和弹窗：它们出现时先把网页藏起来
for (const sel of ['#ctx-menu', '#modal-mask']) {
  new MutationObserver(() => {
    const covered = ['#ctx-menu', '#modal-mask'].some(s => !$(s).classList.contains('hidden'));
    if (covered === ql.covered) return;
    ql.covered = covered;
    const it = qlActive();
    if (it && panel.open) {
      if (isWebTab(it)) { if (covered) api.qlViewShow({ tabId: it.id, visible: false }); else { qlPlace(); api.qlViewShow({ tabId: it.id, visible: true }); } }
      else if (isNative(it) && it.hwnd) { if (!covered) qlPlace(); api.qlShow(it.hwnd, !covered); }
    }
  }).observe($(sel), { attributes: true, attributeFilter: ['class'] });
}

// 顶栏按钮：打开 / 收起速览窗
$('#btn-ego').onclick = () => {
  if (panel.open) { closePanel(); return; }
  const it = qlActive() || ql.items[ql.items.length - 1];
  if (it) qlActivate(it); else qlNewStart();
};
