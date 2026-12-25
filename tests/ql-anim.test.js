const test = require('node:test');
const assert = require('node:assert');
const { createAnimDriver } = require('../src/ql-anim.js');

// 假时钟 + 手动定时器：完全确定，不依赖真实时间
function fakeTimers() {
  let t = 0;
  let seq = 0;
  const fns = new Map();
  return {
    now: () => t,
    schedule: fn => { const id = ++seq; fns.set(id, fn); return id; },
    cancel: id => { fns.delete(id); },
    tick: (dt = 16) => { t += dt; for (const fn of [...fns.values()]) fn(); },
    count: () => fns.size,
  };
}

const FROM = { x: 0, y: 0, width: 10, height: 10 };
const TO = { x: 100, y: 0, width: 10, height: 10 };

test('run 按帧插值，t>=1 落到 to 并自停', () => {
  const ft = fakeTimers();
  const calls = [];
  const d = createAnimDriver({ setBounds: (id, r) => calls.push([id, r]), schedule: ft.schedule, cancel: ft.cancel, now: ft.now });
  d.run('t1', FROM, TO, 100);
  assert.ok(d.isRunning());
  ft.tick(50);
  const mid = calls[calls.length - 1][1];
  assert.ok(mid.x > 0 && mid.x < 100, 'mid should be between from/to');
  ft.tick(100);
  assert.deepStrictEqual(calls[calls.length - 1], ['t1', TO]);
  assert.ok(!d.isRunning(), 'driver should self-stop at t>=1');
  assert.strictEqual(ft.count(), 0);
});

test('stop 取消 timer，之后不再有 setBounds（切标签/拖宽的 cancel 路径）', () => {
  const ft = fakeTimers();
  const calls = [];
  const d = createAnimDriver({ setBounds: (id, r) => calls.push(r), schedule: ft.schedule, cancel: ft.cancel, now: ft.now });
  d.run('t1', FROM, TO, 100);
  ft.tick(16);
  d.stop();
  assert.ok(!d.isRunning());
  const n = calls.length;
  ft.tick(16); ft.tick(16); ft.tick(100);
  assert.strictEqual(calls.length, n, 'no setBounds after stop');
});

test('新 run 取消旧插值（不会有两个 timer 打架）', () => {
  const ft = fakeTimers();
  const d = createAnimDriver({ setBounds: () => {}, schedule: ft.schedule, cancel: ft.cancel, now: ft.now });
  d.run('a', FROM, TO, 100);
  d.run('b', FROM, TO, 100);
  assert.strictEqual(ft.count(), 1, 'only one timer alive');
  ft.tick(200);
  assert.ok(!d.isRunning());
});