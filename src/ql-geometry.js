'use strict';
// 速览窗 view 层纯逻辑：bounds 换算 / 缓动 / 插值。无 electron 依赖（计划②③复用，签名锁定）。

/**
 * 槽位 rect（视口坐标）→ 主窗口相对 DIP 的 view bounds，clamp 防越界（不抛错）。
 * @param {{x:number,y:number,width:number,height:number}} rect 槽位 client rect
 * @param {{width:number,height:number}} win 主窗口尺寸（DIP）
 * @returns {{x:number,y:number,width:number,height:number}} clamp 后：x/y≥0、width/height≥0、x+width≤win.width、y+height≤win.height
 */
function slotToViewBounds(rect, win) {
  let x = Math.max(0, rect.x || 0);
  let y = Math.max(0, rect.y || 0);
  let width = Math.max(0, rect.width || 0);
  let height = Math.max(0, rect.height || 0);
  if (x + width > win.width) width = Math.max(0, win.width - x);
  if (y + height > win.height) height = Math.max(0, win.height - y);
  return { x, y, width, height };
}

// cubic-bezier(.16, 1, .3, 1)：与 style.css --ease-swift 同一条曲线。
const P1X = 0.16, P1Y = 1, P2X = 0.3, P2Y = 1;

// 三次贝塞尔分量（p0=0, p3=1 归一）
function bez(a, b, s) {
  const u = 1 - s;
  return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s;
}

/**
 * easeSwift(t)：t∈[0,1] → 缓动值；端点精确 0/1，内部二分求解 x(s)=t 再取 y(s)。
 */
function easeSwift(t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0, hi = 1, s = t;
  for (let i = 0; i < 60; i++) {
    s = (lo + hi) / 2;
    if (bez(P1X, P2X, s) < t) lo = s; else hi = s;
  }
  return bez(P1Y, P2Y, s);
}

/**
 * interpolateRect(from, to, t)：逐分量线性插值，t∈[0,1]。
 */
function interpolateRect(from, to, t) {
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    width: from.width + (to.width - from.width) * t,
    height: from.height + (to.height - from.height) * t,
  };
}

module.exports = { slotToViewBounds, easeSwift, interpolateRect };