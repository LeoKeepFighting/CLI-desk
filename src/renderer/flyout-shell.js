'use strict';
// 速览悬浮窗外壳逻辑：收主渲染进程快照画标签行/缩放百分比；点击一律回传主渲染进程
// 合成点击隐藏 DOM 执行（状态单一来源在主渲染进程，外壳零状态决策）。
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
hydrateIcons(); // 首栏静态 data-icon 占位

let lastStartKey = ''; // 开始页数据未变不重建：保输入框焦点/已输内容

function renderStart(s) {
  const box = $('#shell-start');
  if (!s.startActive) { box.classList.add('hidden'); box.innerHTML = ''; lastStartKey = ''; return; }
  box.classList.remove('hidden'); // 第七轮白屏根因：漏了这行，开始页渲染了也永远 display:none
  const key = JSON.stringify([s.files, s.urls]);
  if (key === lastStartKey) return;
  lastStartKey = key;
  const files = s.files || [], urls = s.urls || [];
  const item = (attr, val, ic, label, sub) =>
    `<button class="ql-recent-item" ${attr}="${esc(val)}" title="${esc(val)}">${icon(ic, 14)}<span>${esc(label)}</span>${sub ? `<em>${esc(sub)}</em>` : ''}</button>`;
  box.innerHTML = `<div class="ql-start">
    <div class="ql-start-title">${icon('panelRight', 22)}<span>速览窗</span></div>
    <input class="text-input ql-input" placeholder="输入网址、搜索内容，或粘贴文件路径" spellcheck="false">
    <div class="ql-actions"><button class="btn btn-secondary" data-startbrowser="1">${icon('globe', 15)}打开浏览器</button></div>
    <div class="ql-section"><div class="ql-recent-head">最近打开的文件</div>
      <div class="ql-recent">${files.length ? files.map(f => item('data-file', f.path, 'fileText', baseName(f.path))) : '<div class="ql-empty">还没有。在会话里点文件名，或者把文件路径粘贴到上面的输入框</div>'}</div></div>
    <div class="ql-section"><div class="ql-recent-head">最近打开的网页</div>
      <div class="ql-recent">${urls.length ? urls.map(u => item('data-url', u, 'globe', u.replace(/^https?:\/\//, ''))) : '<div class="ql-empty">还没有</div>'}</div></div>
  </div>`;
  hydrateIcons(box);
}
function baseName(p) { const s = String(p || ''); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i >= 0 ? s.slice(i + 1) : s; }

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
  renderStart(s);
  hydrateIcons($('#shell-tabs'));
});

// 开始页交互回传：输入框回车 / 最近项 / 打开浏览器
$('#shell-start').addEventListener('keydown', e => {
  if (e.target.classList.contains('ql-input') && e.key === 'Enter') window.flyout.sendCmd({ startText: e.target.value });
});
$('#shell-start').addEventListener('click', e => {
  const f = e.target.closest('[data-file]');
  if (f) { window.flyout.sendCmd({ startPick: { kind: 'file', v: f.dataset.file } }); return; }
  const u = e.target.closest('[data-url]');
  if (u) { window.flyout.sendCmd({ startPick: { kind: 'url', v: u.dataset.url } }); return; }
  if (e.target.closest('[data-startbrowser]')) window.flyout.sendCmd({ startBrowser: 1 });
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