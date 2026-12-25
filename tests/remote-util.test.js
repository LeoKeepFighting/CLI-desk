const test = require('node:test');
const assert = require('node:assert');
const { lastSnippet, pickLanIp, allocTermId, pairUrl, wheelSeq } = require('../src/remote-util.js');

test('lastSnippet 去 ANSI、取最后非空行、截断', () => {
  assert.equal(lastSnippet('\x1b[32mok\x1b[0m\r\nfoo \r\n  \r\n'), 'foo');
  assert.equal(lastSnippet('abcdefghij', 3), 'abc');
  assert.equal(lastSnippet(''), '');
});

test('pickLanIp 跳过 internal 与 IPv6', () => {
  // 不断言具体 IP（机器相关），只断言形态
  const ip = pickLanIp();
  assert.ok(ip === null || /^\d+\.\d+\.\d+\.\d+$/.test(ip));
});

test('allocTermId 取第一个空闲 r<N>', () => {
  assert.equal(allocTermId([]), 'r1');
  assert.equal(allocTermId(['r1', 't2']), 'r2');
  assert.equal(allocTermId(['r1', 'r2', 'r3']), 'r4');
});

test('pairUrl 拼出带 fragment token 的局域网地址', () => {
  assert.equal(pairUrl('192.168.1.5', 38231, 'abc'), 'http://192.168.1.5:38231/#k=abc');
});

// ---------- 滑动滚轮序列（验收#2 二轮：TUI 屏内绘制、scrollback 恒空，滚动=TUI 收滚轮事件） ----------

test('wheelSeq 正 lines → SGR 滚轮下 65 按压+释放成对，坐标取网格中心', () => {
  const one = '\x1b[<65;60;15M\x1b[<65;60;15m';
  assert.equal(wheelSeq(3, 120, 30), one.repeat(3));
});

test('wheelSeq 负 lines → 滚轮上 64', () => {
  assert.ok(wheelSeq(-2, 80, 24).startsWith('\x1b[<64;40;12M'));
});

test('wheelSeq 单次钳制 ±50；0/NaN/非数 → 空串；cols/rows 缺省 80x24', () => {
  assert.equal(wheelSeq(0), '');
  assert.equal(wheelSeq(NaN), '');
  assert.equal(wheelSeq('x'), '');
  assert.equal((wheelSeq(999).match(/M/g) || []).length, 50);
  assert.ok(wheelSeq(1).startsWith('\x1b[<65;40;12M'));
});