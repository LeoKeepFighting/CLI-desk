'use strict';
// CDP 操作（计划② Task 4）：click/type/wheel/navigate/js/直通 + parseLocator 纯函数。
// 错误文案定格（spec §5）：
//   ref 失效   '引用已失效（页面已导航或元素不存在），请重新 snapshot'
//   locator 无命中  '定位器无命中: <原文>'
//   view 缺失  'view 不存在或已崩溃'（由 ql-cdp 抛出）
//   非 http(s)  '只允许 http/https'
// locator 的 role name 匹配是页面内近似（aria-label/title/textContent/value/placeholder 依次取），
// 一期以语料/验收 diff 校正；css 选择器非法按无命中处理（querySelector 抛错吞为 locErr）。

const E_STALE = '引用已失效（页面已导航或元素不存在），请重新 snapshot';
const E_PROTO = '只允许 http/https';
const locErr = s => `定位器无命中: ${s}`;

// role → 原生标签兜底选择器（role loc 也要命中原生 <button>/<a> 等，不只 [role=…]）
const ROLE_TAGS = {
  button: 'button,[role="button"],input[type="button"],input[type="submit"]',
  link: 'a,[role="link"]',
  textbox: 'input,textarea,[contenteditable=""],[contenteditable="true"],[role="textbox"]',
  checkbox: 'input[type="checkbox"],[role="checkbox"]',
  radio: 'input[type="radio"],[role="radio"]',
  combobox: 'select,[role="combobox"]',
  listbox: '[role="listbox"]',
  searchbox: 'input[type="search"],[role="searchbox"]',
  spinbutton: 'input[type="number"],[role="spinbutton"]',
  heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]',
  image: 'img,[role="img"]',
  dialog: 'dialog,[role="dialog"],[role="alertdialog"]',
};

function parseLocator(s) {
  if (typeof s !== 'string' || !s) return null;
  let m = /^role:([\w-]+)\[name="(.*)"\]$/.exec(s);
  if (m) return { kind: 'role', role: m[1], name: m[2] };
  m = /^css:(.+)$/.exec(s);
  if (m) return { kind: 'css', selector: m[1] };
  m = /^href:(.+)$/.exec(s);
  if (m) return { kind: 'href', url: m[1] };
  return null;
}

function buildLocatorExpr(spec) {
  if (spec.kind === 'css') return `document.querySelector(${JSON.stringify(spec.selector)})`;
  if (spec.kind === 'href') return `document.querySelector('a[href=' + ${JSON.stringify(spec.url)} + ']')`;
  const sel = ROLE_TAGS[spec.role] || `[role="${spec.role}"]`;
  return '(function(){var N=' + JSON.stringify(spec.name) + ';'
    + 'function acc(el){return (el.getAttribute("aria-label")||el.getAttribute("title")||el.textContent||el.value||el.getAttribute("placeholder")||"").trim();}'
    + 'var c=document.querySelectorAll(' + JSON.stringify(sel) + ');'
    + 'for(var i=0;i<c.length;i++){if(acc(c[i])===N)return c[i];}'
    + 'return null;})()';
}

function createQlOps({ cdp, getRefs, invalidateRefs }) {
  const domEnabled = new Set();

  async function ensureDom(tabId) {
    if (domEnabled.has(tabId)) return;
    try { await cdp.send(tabId, 'DOM.enable'); } catch { /* 部分环境免 enable */ }
    domEnabled.add(tabId);
  }

  // target：ref（数字或 '@N'/纯数字串）或 locator 串 → 页面内 objectId
  async function resolveObjectId(tabId, target) {
    let refNum = null;
    if (typeof target === 'number') refNum = target;
    else if (typeof target === 'string') {
      const t = target.trim();
      if (/^@?\d+$/.test(t)) refNum = parseInt(t.replace(/^@/, ''), 10);
    }
    if (refNum != null) {
      const refs = (typeof getRefs === 'function' && getRefs(tabId)) || null;
      const info = refs && refs.get(refNum);
      if (!info || info.backendNodeId == null) throw new Error(E_STALE);
      await ensureDom(tabId);
      try {
        const r = await cdp.send(tabId, 'DOM.resolveNode', { backendNodeId: info.backendNodeId });
        const objectId = r && r.object && r.object.objectId;
        if (!objectId) throw new Error(E_STALE);
        return objectId;
      } catch (e) {
        if (e && e.message === E_STALE) throw e;
        throw new Error(E_STALE); // resolveNode 失败 = 节点已陈旧（页面导航/重绘）
      }
    }
    if (typeof target !== 'string') throw new Error(locErr(String(target)));
    const spec = parseLocator(target);
    if (!spec) throw new Error(locErr(target));
    const r = await cdp.send(tabId, 'Runtime.evaluate', { expression: buildLocatorExpr(spec), returnByValue: false });
    const objectId = r && r.result && r.result.objectId;
    if (!objectId) throw new Error(locErr(target)); // 无命中或选择器非法（exceptionDetails）一律定格文案
    return objectId;
  }

  async function click(tabId, target) {
    const objectId = await resolveObjectId(tabId, target);
    const r = await cdp.send(tabId, 'Runtime.callFunctionOn', {
      objectId,
      returnByValue: true, // 默认 false 时坐标对象不回传 value，只给 objectId 引用
      // 先滚入视野再取中心坐标（视口外元素直接点会脱靶；scrollIntoView 不触发导航事件）
      functionDeclaration: 'function(){this.scrollIntoView({block:"center",inline:"center"});var b=this.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};}',
    });
    const box = r && r.result && r.result.value;
    if (!box) throw new Error(E_STALE);
    // 预热输入路由：load 后立即派发的合成鼠标事件会被渲染器丢弃（实测只丢首发），
    // 先发一枚 mouseMoved 到目标点即可让后续 press/release 正常送达（探针 D：零间隔仍中）
    await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 });
    await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
    await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 });
    return { clicked: true, x: box.x, y: box.y };
  }

  async function type(tabId, target, text) {
    const objectId = await resolveObjectId(tabId, target);
    await cdp.send(tabId, 'Runtime.callFunctionOn', { objectId, functionDeclaration: 'function(){this.focus();return true;}' });
    await cdp.send(tabId, 'Input.insertText', { text: String(text == null ? '' : text) });
    return { typed: true };
  }

  async function wheel(tabId, opts) {
    const o = opts || {};
    const dx = Number(o.dx) || 0;
    const dy = Number(o.dy) || 0;
    const c = await cdp.send(tabId, 'Runtime.evaluate', { expression: '({x:window.innerWidth/2,y:window.innerHeight/2})', returnByValue: true });
    const p = (c && c.result && c.result.value) || { x: 0, y: 0 };
    // 同 click：mouseWheel 走同一合成输入管线，先预热
    await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 });
    await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: dx, deltaY: dy });
    return { scrolled: true, dx, dy };
  }

  async function navigate(tabId, url) {
    const u = String(url == null ? '' : url);
    if (!/^https?:\/\//i.test(u)) throw new Error(E_PROTO);
    const r = await cdp.send(tabId, 'Page.navigate', { url: u });
    if (r && r.errorText) throw new Error(r.errorText);
    // 导航即作废 refMap（不等 view-nav 事件，杜绝竞态窗口内用旧 ref 误操作）
    if (typeof invalidateRefs === 'function') invalidateRefs(tabId);
    return { navigated: u };
  }

  async function js(tabId, snippet) {
    const r = await cdp.send(tabId, 'Runtime.evaluate', { expression: String(snippet), awaitPromise: true, returnByValue: true });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(String((d.exception && d.exception.description) || d.text || 'js 执行失败'));
    }
    return { result: r && r.result ? r.result.value : undefined };
  }

  async function cdpPass(tabId, method, params) {
    return cdp.send(tabId, method, params || {});
  }

  return { click, type, wheel, navigate, js, cdp: cdpPass, parseLocator };
}

module.exports = { createQlOps, parseLocator, E_STALE, E_PROTO, locErr };