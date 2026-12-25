const test = require('node:test');
const assert = require('node:assert');
const { createRing } = require('../src/remote-ring.js');

test('append 后 replay 按序取回', () => {
  const r = createRing();
  r.append('ab'); r.append('cd');
  assert.equal(r.replay(), 'abcd');
});

test('超上限时丢最旧、保最新', () => {
  const r = createRing(4);
  r.append('ab'); r.append('cd'); r.append('ef');
  assert.equal(r.replay(), 'cdef'); // 整 chunk 粒度丢弃：'cd' 起保留
  assert.ok(r.length() <= 4 + 2);   // 丢弃按 chunk 边界，至多超一个 chunk
});

test('空 ring replay 为空串', () => {
  assert.equal(createRing().replay(), '');
});

test('length 反映保留量', () => {
  const r = createRing(10);
  r.append('12345'); r.append('67890');
  assert.equal(r.length(), 10);
});