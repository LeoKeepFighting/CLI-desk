'use strict';
// 配对二维码 SVG（计划 Task 3）。qrcode-generator 只算模块矩阵，SVG 手拼——
// 不用它的 createSvgTag，避免版本 API 差异。模块矩形带 x= 属性（测试按 <rect x= 计数）。
const qrcode = require('qrcode-generator');

function qrSvg(text, opts = {}) {
  if (!text || typeof text !== 'string') throw new Error('qrSvg: empty text');
  const cellSize = opts.cellSize || 4;
  const margin = opts.margin == null ? 4 : opts.margin;
  const qr = qrcode(0, 'M'); // typeNumber 0 = 自动版本；纠错 M
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const size = (n + margin * 2) * cellSize;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`
    + `<rect width="100%" height="100%" fill="#fff"/>`;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) {
        s += `<rect x="${(c + margin) * cellSize}" y="${(r + margin) * cellSize}" width="${cellSize}" height="${cellSize}"/>`;
      }
    }
  }
  return s + '</svg>';
}

module.exports = { qrSvg };