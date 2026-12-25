const test = require('node:test');
const assert = require('node:assert');
const g = require('../src/ql-geometry.js');
test('slotToViewBounds passthrough', () => {
  assert.deepStrictEqual(g.slotToViewBounds({x:10,y:20,width:100,height:50},{width:800,height:600}), {x:10,y:20,width:100,height:50});
});
test('slotToViewBounds clamps negative origin', () => {
  assert.deepStrictEqual(g.slotToViewBounds({x:-5,y:-5,width:10,height:10},{width:100,height:100}), {x:0,y:0,width:10,height:10});
});
test('slotToViewBounds clamps overflow', () => {
  assert.deepStrictEqual(g.slotToViewBounds({x:90,y:90,width:50,height:50},{width:100,height:100}), {x:90,y:90,width:10,height:10});
});
test('easeSwift endpoints + monotonic + ease-out front-loaded', () => {
  assert.strictEqual(g.easeSwift(0), 0); assert.strictEqual(g.easeSwift(1), 1);
  let prev = 0;
  for (let t = 0.05; t <= 1.0001; t += 0.05) { const v = g.easeSwift(t); assert.ok(v >= prev - 1e-9, `not monotonic at ${t}`); prev = v; }
  assert.ok(g.easeSwift(0.3) > 0.6, 'expected front-loaded ease-out');
});
test('interpolateRect endpoints and midpoint', () => {
  const from = {x:0,y:0,width:10,height:10}, to = {x:14,y:4,width:20,height:30};
  assert.deepStrictEqual(g.interpolateRect(from, to, 0), from);
  assert.deepStrictEqual(g.interpolateRect(from, to, 1), to);
  assert.deepStrictEqual(g.interpolateRect(from, to, 0.5), {x:7,y:2,width:15,height:20});
});