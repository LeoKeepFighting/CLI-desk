'use strict';
// 速览窗 view 开合动画的插值驱动器。纯逻辑 + 可注入定时器/时钟，node:test 可测（tests/ql-anim.test.js）。
// 审查发现：插值 timer 若只被"新动画请求"取消，切标签/拖宽期间动画会用旧 rect 覆盖正确 bounds，
// 结束后停在旧位置造成持久错位。stop() 即取消原语：渲染进程在切标签/拖宽开始时发 action:'cancel'。
const { easeSwift, interpolateRect } = require('./ql-geometry');

/**
 * createAnimDriver({ setBounds, schedule, cancel, now })
 * - setBounds(tabId, rect)：应用 bounds（主进程注入 q.setBounds）
 * - schedule(fn, ms)：启动周期回调，返回句柄（默认 setInterval）
 * - cancel(handle)：清除（默认 clearInterval）
 * - now()：毫秒时间戳（默认 Date.now）
 * 返回 { run(tabId, from, to, duration), stop(), isRunning() }
 */
function createAnimDriver({ setBounds, schedule = setInterval, cancel = clearInterval, now = Date.now }) {
  let timer = null;
  function stop() { if (timer !== null) { cancel(timer); timer = null; } }
  function run(tabId, from, to, duration) {
    stop(); // 新动画即取消旧插值
    const t0 = now();
    timer = schedule(() => {
      const t = Math.min(1, (now() - t0) / duration);
      setBounds(tabId, interpolateRect(from, to, easeSwift(t)));
      if (t >= 1) stop();
    }, 16);
  }
  return { run, stop, isRunning: () => timer !== null };
}

module.exports = { createAnimDriver };