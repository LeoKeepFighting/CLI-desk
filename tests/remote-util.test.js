const test = require('node:test');
const assert = require('node:assert');
const { lastSnippet, pickLanIp, allocTermId, pairUrl } = require('../src/remote-util.js');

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

