'use strict';
/* global $, esc, icon, api, state, toast, openPanel, closePanel, panel, baseNameOf, KIND_ICON, KIND_LABEL, tabs, activeId,
          openImagePreview, openMarkdownPreview, openCodePreview, openPdfPreview */
// ==========================================================================
// 速览窗：右侧面板顶部的一排标签，网页和文件都在这里看。
//  - 网页：用户/agent 标签都是主进程 WebContentsView 内嵌渲染（agent 页由接管桥控制）
//  - 文件：图片 / Markdown / 代码 / PDF，用现有的预览渲染
// 收起速览窗不会关掉标签；× 关普通标签、收起任务页（进后台角标）；右键菜单按标签身份判定：用户网页=交给 agent，挂接页=取消接管/彻底关闭，agent 页=彻底关闭。
// ==========================================================================

// flyoutGate=窗口化即 true：压滑入插值/panel-in 闪帧（开面板当帧判定）；flyout=主进程确认悬浮已起才 true：隐藏主窗面板
const ql = { items: [], activeId: null, seq: 0, covered: false, bg: [], bgOpen: false, ctxOpen: false, flyout: false, flyoutGate: false, flyoutActive: false, winMax: false };
const qlDiag = m => api.qlDiag(m); // 诊断日志（E:\Workstation\99-temp\ql-diag.log）
const QL_MAX_WEB = 8;
const QL_RECENT_FILES = 5;
const QL_HOME = 'https://www.bing.com/';

const qlActive = () => ql.items.find(i => i.id === ql.activeId) || null;
const hostOf = url => { try { return new URL(url).host; } catch { return url; } };
// 网页缩放百分比显示:与主进程同一公式(factor=1.2^level,E45 实测)
const qlZoomPct = level => Math.round(Math.pow(1.2, level || 0) * 100) + '%';
const isWebTab = it => !!(it && it.view); // 网页标签：WebContentsView 内嵌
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
  qlFlyoutSnap();
}

function qlActivate(it) {
  qlDiag('[activate] ' + (it && it.id) + ' agent=' + !!(it && it.agent) + ' title=' + (it && qlTitle(it)));
  api.qlViewAnim({ action: 'cancel' }); // 切标签/重激活即停旧插值，防止动画覆盖新 bounds（审查 #1）
  for (const x of ql.items) {
    if (x === it) continue;
    if (isWebTab(x)) api.qlViewShow({ tabId: x.id, visible: false });
  }
  ql.activeId = it.id;
  // 悬浮窗随活动标签走：网页 tab 迁 view；开始页外壳自画；文件预览退悬浮窗回窗内停靠
  if (api.qlFlyoutReport) api.qlFlyoutReport({ open: isWebTab(it) || it.kind === 'start', web: isWebTab(it) ? 'web' : it.kind === 'start' ? 'start' : '', tabId: it.id, panelW: parseInt(getComputedStyle($('#side-panel')).width) || 480, theme: document.documentElement.getAttribute('data-theme') || 'light' });
  if (isWebTab(it)) qlShowView(it);
  else if (it.kind === 'start') qlShowStart(it);
  else if (it.r.kind === 'image') openImagePreview(it.tab, it.r, it.text, it.row);
  else if (it.r.kind === 'markdown') openMarkdownPreview(it.r);
  else if (it.r.kind === 'code') openCodePreview(it.r);
  else if (it.r.kind === 'pdf') openPdfPreview(it.r);
  qlRenderTabs();
}

function qlCloseItem(it, force) { // force=true（右键「关闭」）：跳过「收起」分支，真销毁
  qlDiag('[close-item] ' + (it && it.id) + ' force=' + !!force + ' agent=' + !!(it && it.agent) + ' title=' + (it && qlTitle(it)));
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
  if (isWebTab(it)) api.qlViewClose({ tabId: it.id }); // 网页标签：直接销毁 view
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
const bgKey = b => String(b.tabId); // 后台列表键：view 标签=tabId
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
// 后台列表里的"彻底关闭"：走 ql:view-close（主进程同步控制面 + 删标签），和 × 的"只收起"语义分开
function qlKillBg(key) {
  const i = ql.bg.findIndex(b => bgKey(b) === String(key));
  if (i < 0) return;
  const b0 = ql.bg[i];
  ql.bg.splice(i, 1); qlRenderBgPop();
  api.qlViewClose({ tabId: b0.item.id });
}
function qlRestoreBg(key) {
  const i = ql.bg.findIndex(b => bgKey(b) === String(key));
  if (i < 0) return;
  const b = ql.bg.splice(i, 1)[0];
  ql.bgOpen = false; qlBgCovered = null; // 激活接管显隐，cover 不用恢复旧窗口
  // view 标签（桥 tab.close 收进来的）：原 item 复原
  const it = b.item;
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
// 网页标签：内容区只是 .web-slot 占位，真正的画面是浮在 DOM 之上的 WebContentsView
function qlShowView(it) {
  // 闸门在 openPanel 之前判定：窗口化当帧即压动画（迁父失败回退窗内停靠时面板不会消失）
  ql.flyoutGate = !ql.winMax;
  const wasOpen = panel.open; // 只有"面板从关到开"才滑入；面板已开的标签切换不滑
  const ui = openPanel(it.kind, {
    onResize: qlPlace,
    onClose: () => { api.qlViewShow({ tabId: it.id, visible: false }); },
  });
  // 窗口化：面板当帧即隐藏（不等主进程回执），主窗不再闪内开画面；
  // 回执必达（main 对每次 report 都回 state），悬浮起不来会自动恢复显示
  if (ql.flyoutGate) qlPreHidePanel();
  // 第一栏(用户验收 2026-12-25 第二轮):不显示窗口名;后退/前进/刷新放左边(复用 title 槽,flex:1 顶左);
  // 缩放挪到原 actions 位(右侧),译/复制跟在其后;toolbar 空置自动隐藏(:empty)
  const titleSlot = ui.name.parentNode;
  titleSlot.innerHTML = `
      <button class="pv-btn" data-w="back" title="后退">${icon('back', 16, 2)}</button>
      <button class="pv-btn" data-w="forward" title="前进">${icon('chevron', 16, 2)}</button>
      <button class="pv-btn" data-w="reload" title="刷新">${icon('refresh', 15)}</button>`;
  ui.actions.innerHTML = `
      <button class="pv-btn" data-w="zoomOut" title="缩小">${icon('minus', 15, 2)}</button>
      <span class="pv-zoom" data-w="zoomReset" title="重置为 100%" style="cursor:pointer">${qlZoomPct(it.zoom)}</span>
      <button class="pv-btn" data-w="zoomIn" title="放大">${icon('plus', 15, 2)}</button>
      <span class="pv-sep"></span>
      <button class="pv-btn${it.translated ? ' on' : ''}" data-w="translate" title="${it.translated ? '恢复原文' : '翻译成中文'}">译</button>
      <span class="pv-sep"></span>
      <button class="pv-btn" data-w="copy" title="复制链接">${icon('copy', 15)}</button>`;
  ui.toolbar.innerHTML = '';
  const onWebAct = async act => {
    if (act === 'copy') { api.writeClipboard(it.url); toast('已复制链接'); return; }
    if (act === 'back') { api.qlViewNav({ tabId: it.id, n: 1 }); return; }
    if (act === 'forward') { api.qlViewNav({ tabId: it.id, n: 2 }); return; }
    if (act === 'reload') { api.qlViewNav({ tabId: it.id, n: 3 }); return; }
    if (act === 'zoomIn' || act === 'zoomOut' || act === 'zoomReset') {
      const r = await api.qlViewZoom({ tabId: it.id, action: act === 'zoomIn' ? 'in' : act === 'zoomOut' ? 'out' : 'reset' });
      if (r && r.ok) { it.zoom = r.level; const z = ui.actions.querySelector('.pv-zoom'); if (z) z.textContent = qlZoomPct(r.level); qlFlyoutSnap(); }
      return;
    }
    if (act === 'translate') {
      const to = !it.translated;
      if (to) toast('正在翻译成中文…(Strata 本地模型,逐段生效)');
      let r;
      try { r = await api.qlViewTranslate({ tabId: it.id, to }); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; } // invoke 拒绝也不静默(此前"没反应"的可能形态之一)
      if (r && r.ok) {
        it.translated = to;
        const b = ui.actions.querySelector('[data-w="translate"]');
        if (b) { b.classList.toggle('on', to); b.title = to ? '恢复原文' : '翻译成中文'; }
        if (!to) toast('已恢复原文(页面重载)');
        else if (!r.count) toast('该页没有需要翻译的内容');
        else toast(`已翻译成中文(${r.count} 段${r.failed ? ',' + r.failed + ' 段失败' : ''})`);
      } else {
        toast('翻译失败:' + ((r && r.error) || '未知错误'));
      }
    }
  };
  const onWebClick = e => { const b = e.target.closest('[data-w]'); if (b) Promise.resolve(onWebAct(b.dataset.w)).catch(err => toast('操作失败:' + ((err && err.message) || err))); };
  titleSlot.onclick = onWebClick;
  ui.actions.onclick = onWebClick;
  ui.toolbar.onclick = onWebClick;
  const msg = it.loading ? `<div class="pv-miss"><span class="spin"></span>&nbsp; 正在内嵌打开…</div>`
    : it.error ? `<div class="pv-miss">${esc(it.error)}</div>` : '';
  ui.body.innerHTML = `<div class="web-slot">${msg}</div>`;
  qlObserveSlot();
  if (!ql.covered) {
    if (ql.flyoutGate || ql.flyout) {
      // 悬浮态：view 在悬浮窗、bounds 由主进程直设，无滑入动画；可见性照旧管理
      api.qlViewShow({ tabId: it.id, visible: true });
    } else {
      const r = wasOpen ? null : qlSlotRect();
      if (r) {
        api.qlViewAnim({ action: 'open', tabId: it.id, from: { x: r.x + 14, y: r.y, width: r.width, height: r.height }, to: r });
        // 双保险：动画结束（220ms）后按当前槽位再同步一次，动画期间的任何覆盖都被纠正（审查 #1）
        setTimeout(() => { const cur = qlActive(); if (cur && cur.id === it.id && panel.open) qlSyncBounds(cur); }, 260);
      } else qlPlace();
      api.qlViewShow({ tabId: it.id, visible: true });
    }
  }
  qlApplyFlyoutHidden();
  qlFlyoutSnap();
  // 报告面板状态：主进程据此决定是否起悬浮窗（窗口化 + 网页/开始页 + 非最大化）
  if (api.qlFlyoutReport) api.qlFlyoutReport({ open: true, web: 'web', tabId: it.id, panelW: parseInt(getComputedStyle($('#side-panel')).width) || 480, theme: document.documentElement.getAttribute('data-theme') || 'light' });
}
function qlSyncPanelHead(it, ui) {
  const n = (ui && ui.name) || document.querySelector('#side-panel .pv-name');
  const m = (ui && ui.meta) || document.querySelector('#side-panel .pv-meta');
  if (n) { n.textContent = qlTitle(it); n.title = it.url; }
  if (m) m.textContent = hostOf(it.url);
}
// 把当前网页内容区矩形同步给主进程（view 标签送槽位 rect，view 经通道自己跟）
function qlPlace() {
  const it = qlActive();
  if (!it || !panel.open) return;
  if (isWebTab(it)) qlSyncBounds(it);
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
  ql.flyoutGate = !ql.winMax; // 与 qlShowView 同闸门：开始页也要压内开闪帧（第七轮）
  const ui = openPanel('start', {});
  if (ql.flyoutGate) qlPreHidePanel(); // 窗口化：面板当帧隐藏，等悬浮窗接管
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
//  - agent 页（任务页，origin=agent）：[彻底关闭]（× 只是收起；真销毁走菜单）
//  - 其余标签（文件/起始页）：无菜单（× 已负责关闭）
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
  const k = String(it.id);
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
  if (ql.flyoutActive) return null; // 悬浮窗模式：view 在悬浮窗里，滑出主窗右缘不成立；closePanel 走立即收起分支
  const it = qlActive();
  if (!it || !isWebTab(it)) return null;
  const r = qlSlotRect();
  if (!r) return null;
  return { action: 'close', tabId: it.id, from: r, to: { x: innerWidth, y: r.y, width: r.width, height: r.height } };
};
panel.onClosed = () => { ql.bgOpen = false; qlCtxMenuHide(); for (const x of ql.items) if (isWebTab(x)) api.qlViewShow({ tabId: x.id, visible: false }); syncToggle(); };
// 后台浮层在标签栏正下方 = 网页覆盖窗的区域：view 永远盖在 DOM 上面，浮层开着时
// 先把活动覆盖窗藏起来（和模态框的 covered 逻辑同款），否则浮层"开了也看不见"
let qlBgCovered = null;
function qlBgCover() {
  const it = qlActive();
  const key = it && isWebTab(it) ? 'v:' + it.id : null;
  if ((ql.bgOpen || ql.ctxOpen) && key) { // 后台浮层与右键菜单共用遮盖机制（菜单也被网页 view 盖 → 验收反馈②）
    if (qlBgCovered !== key) {
      api.qlViewShow({ tabId: it.id, visible: false });
      qlBgCovered = key;
    }
  } else if (qlBgCovered) {
    const h = qlBgCovered; qlBgCovered = null;
    if (panel.open && !ql.covered && it && key === h) {
      qlPlace();
      api.qlViewShow({ tabId: it.id, visible: true });
    }
  }
}
// 点浮层和角标以外的地方：收起后台窗口浮层
document.addEventListener('click', e => {
  if (!ql.bgOpen) return;
  if (e.target.closest('#ql-bg-pop') || e.target.closest('#ql-bg-entry')) return;
  ql.bgOpen = false; qlRenderTabs(); qlRenderBgPop(); qlBgCover();
}, true);

// ---------- 速览悬浮窗（用户验收 2026-12-25 第五轮）----------
// 悬浮态主窗面板隐藏但活着：状态单一来源仍在这里，外壳(shell)是哑镜像——
// 点击回传此处合成点击隐藏 DOM 执行，所有既有 handler 原样复用。
function qlPreHidePanel() { // 预隐藏：openPanel 当帧收起主窗面板（防内开闪帧），回执 false 时由 onFlyoutState 恢复
  $('#side-panel').classList.add('hidden');
  $('#panel-resizer')?.classList.add('hidden');
}
function qlApplyFlyoutHidden() {
  const el = $('#side-panel');
  if (ql.flyout && panel.open) { // 只加不减：hidden 的移除归 openPanel/closePanel/退悬浮 生命周期
    el.classList.add('hidden');
    $('#panel-resizer')?.classList.add('hidden');
  }
}
function qlFlyoutSnap() {
  if (!ql.flyout || !api.qlFlyoutSnap) return;
  const it = qlActive();
  api.qlFlyoutSnap({
    tabs: ql.items.map(x => ({ id: x.id, title: qlTitle(x), active: x.id === ql.activeId, agent: !!x.agent, loading: !!x.loading, icon: qlIcon(x) })),
    zoom: it ? qlZoomPct(it.zoom) : '100%',
    theme: document.documentElement.getAttribute('data-theme') || 'light',
    // 开始页镜像数据（悬浮窗外壳自绘输入框+最近列表，交互回传主渲染进程）
    startActive: !!(it && it.kind === 'start'),
    files: state.config.qlRecentFiles || [],
    urls: state.config.qlRecent || [],
  });
}
api.onFlyoutState(s => {
  const active = !!(s && s.active);
  ql.flyoutActive = active;
  ql.flyout = active; // 主进程确认才隐藏主窗面板；迁父失败回 false → 面板保持窗内可见
  if (!active && panel.open) { // 悬浮回窗内：面板与调宽条恢复显示
    $('#side-panel').classList.remove('hidden');
    $('#panel-resizer')?.classList.remove('hidden');
  }
  qlApplyFlyoutHidden();
  if (active) qlFlyoutSnap();
});
api.onFlyoutWinmode(s => {
  ql.winMax = !!(s && s.maximized);
  ql.flyoutGate = !ql.winMax;
  qlApplyFlyoutHidden();
  if (ql.flyout) qlFlyoutSnap();
});
api.onFlyoutResync(() => qlFlyoutSnap()); // 外壳加载完重推快照（补标签行竞态）
api.onFlyoutCmd(c => {
  if (!c) return;
  const q = sel => document.querySelector('#side-panel ' + sel);
  if (c.w) q('[data-w="' + c.w + '"]')?.click();
  else if (c.tab) q('[data-ql="' + c.tab + '"]')?.click();
  else if (c.x) q('[data-qlx="' + c.x + '"]')?.click();
  // 开始页镜像交互：输入框回车/最近项/打开浏览器 → 转发隐藏 DOM 既有 handler
  else if (c.startText != null) {
    const inp = q('.ql-input');
    if (inp) { inp.value = String(c.startText); inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }
  } else if (c.startPick) {
    const attr = c.startPick.kind === 'file' ? 'data-file' : 'data-url';
    const btn = [...document.querySelectorAll('#side-panel [' + attr + ']')].find(el => el.getAttribute(attr) === c.startPick.v);
    if (btn) btn.click();
  } else if (c.startBrowser) q('[data-start="browser"]')?.click();
});
api.onFlyoutReeval(() => { const it = qlActive(); if (panel.open && it && isWebTab(it)) qlShowView(it); }); // 取消最大化：重报告 → 主进程起悬浮窗（面板已关则不动）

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
  }
});
// 网页里 window.open 出来的链接（主进程转过来的）
api.onQlOpenUrl(url => qlOpenWeb(url));

// 网页 view 会盖住菜单和弹窗：它们出现时先把网页藏起来
for (const sel of ['#ctx-menu', '#modal-mask']) {
  new MutationObserver(() => {
    const covered = ['#ctx-menu', '#modal-mask'].some(s => !$(s).classList.contains('hidden'));
    if (covered === ql.covered) return;
    ql.covered = covered;
    const it = qlActive();
    if (it && panel.open) {
      if (isWebTab(it)) { if (covered) api.qlViewShow({ tabId: it.id, visible: false }); else { qlPlace(); api.qlViewShow({ tabId: it.id, visible: true }); } }
    }
  }).observe($(sel), { attributes: true, attributeFilter: ['class'] });
}

// 顶栏按钮：打开 / 收起速览窗
$('#btn-ego').onclick = () => {
  if (panel.open) { closePanel(); return; }
  const it = qlActive() || ql.items[ql.items.length - 1];
  if (it) qlActivate(it); else qlNewStart();
};
