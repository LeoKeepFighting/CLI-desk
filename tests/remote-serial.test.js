const test = require('node:test');
const assert = require('node:assert');
const { createSerial } = require('../src/remote-serial.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('push 严格串行：前一任务整条链走完，后一任务才开始', async () => {
  const push = createSerial();
  const log = [];
  push(async () => { log.push('a1'); await sleep(30); log.push('a2'); });
  push(async () => { log.push('b1'); await sleep(5); log.push('b2'); });
  await sleep(150);
  assert.deepEqual(log, ['a1', 'a2', 'b1', 'b2']);
});

test('前任务抛错不堵队列：后一任务照常执行', async () => {
  const push = createSerial();
  const log = [];
  push(async () => { throw new Error('boom'); });
  push(async () => { log.push('ran'); });
  await sleep(60);
  assert.deepEqual(log, ['ran']);
});

test('模拟连发两条远程输入：msg→\\r 对不交错合并（评审 Important #2 回归位）', async () => {
  const push = createSerial();
  const ptyWrites = [];
  const send = data => push(() => new Promise(resolve => {
    ptyWrites.push(data);
    setTimeout(() => { ptyWrites.push('\r'); resolve(); }, 20); // 缩短版 400ms 两步写入
  }));
  send('msg1');
  send('msg2'); // 同 tick 连发（用户双击发送键的形态）
  await sleep(250);
  assert.deepEqual(ptyWrites, ['msg1', '\r', 'msg2', '\r']);
});