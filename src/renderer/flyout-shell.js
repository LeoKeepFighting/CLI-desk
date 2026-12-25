'use strict';
// 速览悬浮窗外壳逻辑：收主渲染进程快照画标签行/缩放百分比；点击一律回传主渲染进程
// 合成点击隐藏 DOM 执行（状态单一来源在主渲染进程，外壳零状态决策）。
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
hydrateIcons(); // 首栏静态 data-icon 占位

window.flyout.onSnap(snap => {
  const s = snap || {};
  document.documentElement.setAttribute('data-theme', s.theme || 'light');
  $('#shell-tabs').innerHTML = (s.tabs || []).map(t =>
    `<div class="pv-tab${t.active ? ' active' : ''}${t.agent ? ' agent' : ''}" data-id="${esc(t.id)}" title="${esc(t.title)}">
      ${icon(t.icon || 'globe', 14)}<span class="pv-tab-text">${esc(t.title)}</span>${t.loading ? '<span class="spin sm"></span>' : ''}
      <button class="pv-tab-x" data-x="${esc(t.id)}" title="关闭标签">${icon('x', 12, 2)}</button>
    </div>`).join('');
  const z = $('#shell-head .pv-zoom');
  if (z) z.textContent = s.zoom || '100%';
  hydrateIcons($('#shell-tabs'));
});

$('#shell-tabs').addEventListener('click', e => {
  const x = e.target.closest('[data-x]');
  if (x) { window.flyout.sendCmd({ x: x.dataset.x }); return; }
  const t = e.target.closest('[data-id]');
  if (t) window.flyout.sendCmd({ tab: t.dataset.id });
});
$('#shell-head').addEventListener('click', e => {
  const b = e.target.closest('[data-w]');
  if (b) window.flyout.sendCmd({ w: b.dataset.w });
});

// 左缘拖拽调宽：逐事件发 movementX，主进程累计改 cardW（右拖收窄/左拖加宽）
$('#shell-resizer').addEventListener('mousedown', e => {
  e.preventDefault();
  const mv = ev => { if (ev.movementX) window.flyout.sendCmd({ rw: ev.movementX }); };
  const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); };
  document.addEventListener('mousemove', mv);
  document.addEventListener('mouseup', up);
});