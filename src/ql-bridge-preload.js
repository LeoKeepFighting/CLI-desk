'use strict';
// 速览接管桥 preload（计划② Task 5）：给每个 ql view 文档注入遮罩 + 边缘提示环 + 底部控制条。
// sandboxed（Electron 默认 contextIsolation:true/sandbox:true，不显式关）→ 只有 ipcRenderer 可用。
// 流程：文档启动发 ql-ctl-hello → main 以 event.sender 反查 tabId 应答 ql-ctl-state；
//   show=false（用户页无任务）什么都不注入；main 在 ownership 变化时推送 ql-ctl-state；
//   导航后 preload 每文档重跑，hello 往返即恢复。
// 页面 CSS 冲突对策：全部关键样式内联 + !important；容器 id 用 ql-bridge-* 前缀。

const { ipcRenderer } = require('electron');

// 边缘提示环主色来源：src/renderer/style.css:24 --brand: #c96442（:root classic 浅色主题主色）
const BRAND = '#c96442';
const Z = 2147483647;
const TOAST_TEXT = '围观中——点「接管」即可操作';
const STATUS = { agent: '🤖 Agent 正在控制', user: '你已接管' };

let injected = false;
let toastOnce = false;
let keyBlocker = null;
let pending = null;
const el = {};

// 内联样式串：每条属性带 !important（压过页面自身样式）
function st(obj) {
  return Object.keys(obj).map(k => `${k}:${obj[k]}!important`).join(';');
}

function build() {
  const mk = (id, style, tag) => {
    const d = document.createElement(tag || 'div');
    d.id = id;
    d.setAttribute('style', style);
    document.documentElement.appendChild(d);
    return d;
  };
  // 遮罩：fixed inset-0、零 tint（背景全透明、不遮挡内容）、agent 模式拦全部输入
  el.mask = mk('ql-bridge-mask', st({
    position: 'fixed', inset: '0', background: 'transparent',
    'z-index': Z, 'pointer-events': 'auto',
  }));
  // 边缘提示环（仅 agent 模式）：2px 渐变描边 + 极淡边缘晕影
  el.glow = mk('ql-bridge-glow', st({
    position: 'fixed', inset: '0', 'z-index': Z, 'pointer-events': 'none', display: 'none',
    border: '2px solid transparent',
    'border-image': `linear-gradient(160deg, ${BRAND}cc, ${BRAND}33 55%, ${BRAND}aa) 1`,
    'box-shadow': `inset 0 0 24px ${BRAND}1f, inset 0 0 64px ${BRAND}0f`,
  }));
  // 底部条：页面底部居中浮动深色 pill；与遮罩同 z、DOM 靠后 → 绘制在上、两模式始终可点
  el.bar = mk('ql-bridge-bar', st({
    position: 'fixed', left: '50%', bottom: '14px', transform: 'translateX(-50%)',
    'z-index': Z, display: 'flex', 'align-items': 'center', gap: '10px',
    background: 'rgba(24,24,27,0.92)', color: '#ffffff', padding: '7px 12px',
    'border-radius': '999px', 'box-shadow': '0 4px 16px rgba(0,0,0,0.35)',
    font: '12px/1.4 system-ui, sans-serif', 'max-width': '90vw',
  }));
  el.col = document.createElement('div');
  el.col.setAttribute('style', st({ display: 'flex', 'flex-direction': 'column', 'min-width': '0' }));
  el.title = document.createElement('div');
  el.title.setAttribute('style', st({ 'font-weight': '600', 'white-space': 'nowrap', overflow: 'hidden', 'text-overflow': 'ellipsis', 'max-width': '40vw' }));
  el.status = document.createElement('div');
  el.status.setAttribute('style', st({ opacity: '0.75', 'font-size': '11px', 'white-space': 'nowrap' }));
  el.col.appendChild(el.title);
  el.col.appendChild(el.status);
  el.bar.appendChild(el.col);
  const mkBtn = (label, action, extra) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.setAttribute('style', st(Object.assign({
      background: 'rgba(255,255,255,0.12)', color: '#fff', border: 'none',
      'border-radius': '999px', padding: '5px 12px', cursor: 'pointer',
      font: '12px system-ui, sans-serif', 'white-space': 'nowrap',
    }, extra || {})));
    // 按钮在隔离世界创建，直接走 ipcRenderer（控制面不暴露给页面主世界，审查 I7）
    if (action) b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); ipcRenderer.send('ql-ctl-action', { action }); });
    el.bar.appendChild(b);
    return b;
  };
  el.takeBtn = mkBtn('接管', null, { background: BRAND });
  el.takeBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); ipcRenderer.send('ql-ctl-action', { action: agentMode ? 'takeOver' : 'handBack' }); });
  // 停止任务=彻底取消（不可逆）：先弹自绘小确认条二次确认（用户验收：原生 dialog 尺寸不可控；
  // 且 showMessageBoxSync 返回数字而非 {response}，主进程解构 bug 曾导致确认无效）
  el.stopBtn = mkBtn('停止任务', null, {});
  el.stopBtn.addEventListener('click', e => {
    e.preventDefault(); e.stopPropagation();
    if (el.confirmTxt) el.confirmTxt.textContent = `停止任务「${el.title.textContent}」？agent 页将彻底关闭，挂接页交还给你。`;
    el.confirm.style.setProperty('display', 'flex', 'important');
    // 用户验收 2026-12-25：确认条从右往左滑入。外层 transform 带 !important 会压过动画，
    // 故动画挂内层；重置内联 animation + 强制 reflow → 每次出现都重放。
    const inner = el.confirmInner;
    inner.style.animation = 'none';
    void inner.offsetWidth;
    inner.style.animation = 'ql-bridge-slide-in .24s cubic-bezier(.2,.7,.2,1)';
  });
  el.animStyle = document.createElement('style');
  el.animStyle.textContent = '@keyframes ql-bridge-slide-in { from { transform: translateX(55vw); opacity: 0; } to { transform: translateX(0); opacity: 1; } }';
  document.documentElement.appendChild(el.animStyle);
  el.confirm = mk('ql-bridge-confirm', st({
    position: 'fixed', left: '50%', bottom: '62px', transform: 'translateX(-50%)',
    'z-index': Z, display: 'none',
    background: 'rgba(24,24,27,0.96)', color: '#fff', padding: '8px 12px',
    'border-radius': '10px', 'box-shadow': '0 4px 16px rgba(0,0,0,0.4)',
    font: '12px/1.5 system-ui, sans-serif', 'max-width': '86vw',
  }));
  el.confirmInner = document.createElement('div');
  el.confirmInner.id = 'ql-bridge-confirm-inner';
  el.confirmInner.setAttribute('style', st({ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': '0' }));
  el.confirm.appendChild(el.confirmInner);
  el.confirmTxt = document.createElement('span');
  el.confirmTxt.setAttribute('style', st({ opacity: '0.9' }));
  const cBtn = (label, action, extra) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.setAttribute('data-qlc', action);
    b.setAttribute('style', st(Object.assign({
      background: 'rgba(255,255,255,0.12)', color: '#fff', border: 'none',
      'border-radius': '999px', padding: '4px 10px', cursor: 'pointer',
      font: '12px system-ui, sans-serif', 'white-space': 'nowrap', flex: 'none',
    }, extra || {})));
    b.addEventListener('click', ev => {
      ev.preventDefault(); ev.stopPropagation();
      el.confirm.style.setProperty('display', 'none', 'important');
      if (action === 'ok') ipcRenderer.send('ql-ctl-action', { action: 'stopTask' });
    });
    el.confirmInner.appendChild(b);
    return b;
  };
  el.confirmInner.appendChild(el.confirmTxt);
  // 用户验收 2026-12-25：确认(停止)在左、取消在右——底条「停止任务」位于右侧，
  // 连点第二下即使误触确认条，落到的也是安全的取消而非红色停止。
  cBtn('停止', 'ok', { background: '#e5484d' }); // 危险色：不可逆操作
  cBtn('取消', 'cancel');
  // 一次性轻提示（首次被拦点击弹，2.5s 自隐，每文档一次）
  el.toast = mk('ql-bridge-toast', st({
    position: 'fixed', left: '50%', bottom: '64px', transform: 'translateX(-50%)',
    'z-index': Z, display: 'none', background: 'rgba(24,24,27,0.9)', color: '#fff',
    padding: '6px 12px', 'border-radius': '8px', font: '12px system-ui, sans-serif',
    'pointer-events': 'none',
  }));
  el.toast.textContent = TOAST_TEXT;
}

function onMaskPointerDown(e) {
  e.preventDefault();
  e.stopPropagation();
  if (!toastOnce && el.toast) {
    toastOnce = true;
    el.toast.style.setProperty('display', 'block', 'important');
    setTimeout(() => { if (el.toast) el.toast.style.setProperty('display', 'none', 'important'); }, 2500);
  }
}
function onMaskWheel(e) { e.preventDefault(); e.stopPropagation(); }
function onDocKey(e) { e.preventDefault(); e.stopPropagation(); }

function setAgentMode(agent) {
  if (!el.mask) return;
  agentMode = agent;
  el.mask.style.setProperty('display', agent ? 'block' : 'none', 'important');
  el.glow.style.setProperty('display', agent ? 'block' : 'none', 'important');
  if (agent && !keyBlocker) {
    keyBlocker = onDocKey;
    document.addEventListener('keydown', keyBlocker, true);
    el.mask.addEventListener('pointerdown', onMaskPointerDown, true);
    el.mask.addEventListener('wheel', onMaskWheel, true);
  } else if (!agent && keyBlocker) {
    document.removeEventListener('keydown', keyBlocker, true);
    el.mask.removeEventListener('pointerdown', onMaskPointerDown, true);
    el.mask.removeEventListener('wheel', onMaskWheel, true);
    keyBlocker = null;
  }
  el.status.textContent = STATUS[agent ? 'agent' : 'user'];
  el.takeBtn.textContent = agent ? '接管' : '归还 agent';
}

function update(state) {
  el.title.textContent = String(state.taskName || state.pageTitle || '');
  setAgentMode(state.ownership !== 'user');
  applyBusy();
}
// busy 握手（审查 C1）：main 在派发合成 click/wheel 前置 true、完事置 false——
// 遮罩临时 pointer-events:none 让路，否则 agent 的点击打在遮罩上且 ops 假成功
let busy = false;
let agentMode = true; // 接管/归还按钮的 action 随当前模式（审查修复：原先写死 takeOver，点「归还 agent」无效）；模块级——setAgentMode 要写它
function applyBusy() {
  if (el.mask) el.mask.style.setProperty('pointer-events', busy ? 'none' : 'auto', 'important');
}
ipcRenderer.on('ql-bridge-busy', (_e, on) => { busy = !!on; applyBusy(); });

function teardown() {
  if (keyBlocker) { document.removeEventListener('keydown', keyBlocker, true); keyBlocker = null; }
  for (const k of ['mask', 'glow', 'bar', 'toast', 'confirm', 'animStyle']) {
    const n = el[k];
    if (n && n.parentNode) n.parentNode.removeChild(n);
  }
  for (const k of Object.keys(el)) delete el[k];
  injected = false;
  toastOnce = false;
}

function whenReady(fn) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
  else fn();
}

ipcRenderer.on('ql-ctl-state', (_e, state) => {
  pending = state;
  whenReady(() => {
    if (!pending) return;
    if (!pending.show) { teardown(); return; } // 用户页无任务：什么都不注入
    if (!injected) { build(); injected = true; }
    update(pending);
  });
});
ipcRenderer.send('ql-ctl-hello');

// 审查 I7：不 exposeInMainWorld——被访问网页（含第三方脚本）的主世界不可触控制面
// （takeOver 劫持 / stopTask 杀终端）。smoke 经底条真实按钮 dispatchEvent 触发动作。