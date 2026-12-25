'use strict';
// 串行队列（评审 Important #2 的修复件）：任务按 push 顺序严格串行——后一任务
// 等前一任务的 promise settle（含其中的 setTimeout 等待）才开始。远程 writeInput /
// injectWhenReady 的 (msg → 400ms → \r) 两步写入对必须整体成对落位：连发两条
// 消息若交错，PTY 会收到 msg1msg2 + 单个 \r，两轮对话被合并成一条提交。
function createSerial() {
  let tail = Promise.resolve();
  return function push(task) {
    const run = tail.then(task);          // tail 恒 fulfilled（下行 catch 过），task 必然执行
    tail = run.catch(() => { });          // 单任务失败不堵队列；run 已有 handler，不会 unhandled rejection
    return run;
  };
}
module.exports = { createSerial };