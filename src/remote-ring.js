'use strict';
// PTY 字节环形缓冲（远程计划 Task 1）：手机侧 scrollback 回放的数据源。
// 主进程原本只有 16ms 合并缓冲（t.buf，发完即清）和 2KB 哨兵环（t.recent），
// 都不可回放；这里补一个可回放的字节历史。
// 丢弃按整 chunk 粒度：超上限时从最旧 chunk 整块丢——边界处至多多丢/少丢一个
// chunk，回放语义可接受（回放只是起点，后续直播帧继续补）。
function createRing(cap = 524288) {
  const chunks = [];
  let total = 0;
  return {
    append(s) {
      if (!s) return;
      chunks.push(s);
      total += s.length;
      while (total > cap && chunks.length > 1) total -= chunks.shift().length;
      // 单 chunk 超上限（PTY 一次性大输出）：只留尾部，防无界增长
      if (total > cap && chunks.length === 1) {
        const only = chunks[0];
        chunks[0] = only.slice(only.length - cap);
        total = cap;
      }
    },
    replay() { return chunks.join(''); },
    length() { return total; },
  };
}

module.exports = { createRing };