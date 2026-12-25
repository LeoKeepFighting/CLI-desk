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
  // 底部条（用户验收 2026-12-25 第二轮）：单 pill 原位变形、尺寸恒定——
  // 正常层 [状态][接管][停止任务] ⇄ 确认层 [确认停止任务?][停止][取消]；
  // 条宽 = 两层内容宽取大（fit()），morph 期间不重测 → 大小不变；内容右往左/左往右滑换。
  el.bar = mk('ql-bridge-bar', st({
    position: 'fixed', left: '50%', bottom: '14px', transform: 'translateX(-50%)',
    'z-index': Z, height: '42px', overflow: 'hidden',
    background: 'rgba(24,24,27,0.92)', color: '#ffffff',
    'border-radius': '999px', 'box-shadow': '0 4px 16px rgba(0,0,0,0.35)',
    font: '12px/1.4 system-ui, sans-serif',
  }));
  const LAYER = st({
    position: 'absolute', top: '0', left: '0', height: '100%',
    display: 'flex', 'align-items': 'center', gap: '10px',
    padding: '0 12px 0 14px', 'white-space': 'nowrap',
    transition: 'transform .26s cubic-bezier(.2,.7,.2,1), opacity .22s ease',
  });
  // 按钮在隔离世界创建，直接走 ipcRenderer（控制面不暴露给页面主世界，审查 I7）
  const mkBtn = (label, extra) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.setAttribute('style', st(Object.assign({
      background: 'rgba(255,255,255,0.12)', color: '#fff', border: 'none',
      'border-radius': '999px', padding: '5px 12px', cursor: 'pointer',
      font: '12px system-ui, sans-serif', 'white-space': 'nowrap', flex: 'none',
    }, extra || {})));
    return b;
  };
  // 正常层：左边只显示 agent 控制状态（用户验收：不显示标签名称）
  el.layerNormal = document.createElement('div');
  el.layerNormal.setAttribute('style', LAYER);
  el.status = document.createElement('div');
  el.status.setAttribute('style', st({ opacity: '0.75', 'font-size': '11px', 'white-space': 'nowrap' }));
  el.layerNormal.appendChild(el.status);
  el.takeBtn = mkBtn('接管', { background: BRAND });
  el.takeBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); ipcRenderer.send('ql-ctl-action', { action: agentMode ? 'takeOver' : 'handBack' }); });
  // 停止任务=彻底取消（不可逆）：原位变形到确认层二次确认（用户验收：原生 dialog 尺寸不可控；
  // 且 showMessageBoxSync 返回数字而非 {response}，主进程解构 bug 曾导致确认无效）
  el.stopBtn = mkBtn('停止任务', {});
  el.stopBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); setConfirming(true); });
  el.layerNormal.appendChild(el.takeBtn);
  el.layerNormal.appendChild(el.stopBtn);
  el.bar.appendChild(el.layerNormal);
  // 确认层：只问是否确认停止（用户验收）；初始右滑出 + 透明。
  // 停止在左、取消在右——「停止任务」按钮在右侧，连点第二下落到安全的取消。
  el.layerConfirm = document.createElement('div');
  // right:0 把确认层拉撑到条宽：margin-right:auto 才有富余把 停止/取消 推到右缘，
  // 与正常态「停止任务」右缘对齐；否则层按内容收缩、右侧留空，两态按钮位置错位（验收第三轮截图）
  el.layerConfirm.setAttribute('style', LAYER + ';' + st({ right: '0', transform: 'translateX(105%)', opacity: '0', 'pointer-events': 'none' }));
  el.confirmTxt = document.createElement('span');
  el.confirmTxt.textContent = '确认停止任务?';
  el.confirmTxt.setAttribute('style', st({ opacity: '0.92', 'margin-right': 'auto' }));
  el.okBtn = mkBtn('停止', { background: '#e5484d' }); // 危险色：不可逆操作
  // 取消与正常态「停止任务」同槽同宽(72px)：变形时 停止 落在 接管 的原位、
  // 取消 落在 停止任务 的原位，两态按钮位置一致不跳(用户验收第四轮)
  el.cancelBtn = mkBtn('取消', { width: '72px' });
  el.cancelBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); setConfirming(false); });
  el.okBtn.addEventListener('click', e => {
    e.preventDefault(); e.stopPropagation();
    setConfirming(false); // 停止成功则 main 推 show=false 拆除整条；失败（任务已不在）滑回正常层
    ipcRenderer.send('ql-ctl-action', { action: 'stopTask' });
  });
  el.layerConfirm.appendChild(el.confirmTxt);
  el.layerConfirm.appendChild(el.okBtn);
  el.layerConfirm.appendChild(el.cancelBtn);
  el.bar.appendChild(el.layerConfirm);
  requestAnimationFrame(fit); // 条宽 = 内容宽（首次布局）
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

// 原位变形状态（用户验收 2026-12-25 第二轮）：确认层滑入时条宽恒定不重测
let confirming = false;
function fit() {
  if (confirming || !el.bar || !el.layerNormal) return;
  // 条宽 = 正常层内容宽；确认层靠 right:0 拉撑到条宽（其 offsetWidth 已不代表内容宽，不能参与测量）
  const w = el.layerNormal.offsetWidth;
  if (w > 0) el.bar.style.setProperty('width', w + 'px', 'important');
}
function setConfirming(on) {
  if (!el.layerNormal || !el.layerConfirm) return;
  confirming = on;
  const n = el.layerNormal.style, c = el.layerConfirm.style;
  if (on) {
    n.setProperty('transform', 'translateX(-70%)', 'important');
    n.setProperty('opacity', '0', 'important');
    n.setProperty('pointer-events', 'none', 'important');
    c.setProperty('transform', 'translateX(0)', 'important');
    c.setProperty('opacity', '1', 'important');
    c.setProperty('pointer-events', 'auto', 'important');
  } else {
    n.setProperty('transform', 'none', 'important');
    n.setProperty('opacity', '1', 'important');
    n.setProperty('pointer-events', 'auto', 'important');
    c.setProperty('transform', 'translateX(105%)', 'important');
    c.setProperty('opacity', '0', 'important');
    c.setProperty('pointer-events', 'none', 'important');
    fit(); // 滑回后按当前模式重测条宽（确认期间模式可能切换过）
  }
}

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
  fit(); // 模式切换文字宽度变化 → 重测条宽（确认期间不重测，保证 morph 大小恒定）
}

function update(state) {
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
  for (const k of ['mask', 'glow', 'bar', 'toast']) {
    const n = el[k];
    if (n && n.parentNode) n.parentNode.removeChild(n);
  }
  for (const k of Object.keys(el)) delete el[k];
  injected = false;
  toastOnce = false;
  confirming = false; // 确认层随 bar 一起拆除；复位标志防止下次 build 时 fit 被跳过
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