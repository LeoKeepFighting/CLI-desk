const test = require('node:test');
const assert = require('node:assert');
const qrcode = require('qrcode-generator');
const { qrSvg } = require('../src/remote-qr.js');

test('空文本抛错', () => {
  assert.throws(() => qrSvg(''), /empty text/);
});

test('SVG 模块矩形数 = 暗模块数（自校验）', () => {
  const text = 'http://1.2.3.4:38231/#k=xyz';
  const svg = qrSvg(text);
  const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
  let dark = 0;
  for (let r = 0; r < qr.getModuleCount(); r++)
    for (let c = 0; c < qr.getModuleCount(); c++) if (qr.isDark(r, c)) dark++;
  // 只数模块矩形（<rect x=...>）；背景白底矩形不带 x 属性，不计
  const rects = (svg.match(/<rect x=/g) || []).length;
  assert.equal(rects, dark);
  assert.ok(svg.startsWith('<svg'));
});

test('同输入输出确定', () => {
  assert.equal(qrSvg('abc'), qrSvg('abc'));
});