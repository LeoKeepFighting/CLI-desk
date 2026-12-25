'use strict';
// 速览接管桥：命名管道服务器（计划② Task 1）。
// clash-api.js 的客户端模式反转到服务端：HTTP/1.1 帧走 \\.\pipe\<name>，一连接一请求一响应。
// 线路格式：POST /api/<cmd>，body = {"args":{…},"termId":"…"}；响应 {"ok":true,"data":…} 或 {"ok":false,"error":"…"}。
const net = require('net');

const PIPE_PREFIX = '\\\\.\\pipe\\';

function createQlBridgeServer({ pipeName, handler, log = () => { } }) {
  const pipePath = PIPE_PREFIX + pipeName;
  let server = null;

  function handleConn(sock) {
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = payload => {
      if (done) return;
      done = true;
      let body;
      try { body = JSON.stringify(payload); } catch { body = '{"ok":false,"error":"响应不可序列化"}'; }
      try {
        sock.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      } catch { }
      try { sock.end(); } catch { }
    };
    sock.on('data', d => {
      if (done) return;
      buf = Buffer.concat([buf, d]);
      const sep = buf.indexOf('\r\n\r\n');
      if (sep < 0) return; // 头还没收完
      const head = buf.slice(0, sep).toString('utf8');
      const after = buf.slice(sep + 4);
      const cm = head.match(/content-length:\s*(\d+)/i);
      const need = cm ? +cm[1] : 0;
      if (after.length < need) return; // body 还没收完
      const m = head.match(/^POST \/api\/([\w.]+) HTTP\/1\.[01]/i);
      if (!m) return finish({ ok: false, error: 'bad request' });
      let bodyObj = {};
      if (need > 0) {
        try { bodyObj = JSON.parse(after.slice(0, need).toString('utf8')); }
        catch { return finish({ ok: false, error: 'JSON body 无效' }); }
      }
      const args = bodyObj && typeof bodyObj.args === 'object' && bodyObj.args ? bodyObj.args : {};
      const termId = bodyObj && typeof bodyObj.termId === 'string' ? bodyObj.termId : undefined;
      let settled = false;
      const respond = r => { if (!settled) { settled = true; finish(r); } };
      Promise.resolve()
        .then(() => handler({ cmd: m[1], args, termId }, respond))
        .catch(e => respond({ ok: false, error: String((e && e.message) || e) }));
    });
    sock.on('error', () => { done = true; try { sock.destroy(); } catch { } });
  }

  function start() {
    if (server) return;
    try {
      server = net.createServer(handleConn);
      server.on('error', e => {
        // 绑定失败（多半是旧实例残留占用）：禁桥不崩
        log('桥管道绑定失败(实例残留占用?): ' + String((e && e.message) || e));
        try { server.close(); } catch { }
        server = null;
      });
      server.listen(pipePath);
    } catch (e) {
      log('桥管道创建失败: ' + String((e && e.message) || e));
      server = null;
    }
  }

  function stop() {
    if (!server) return;
    try { server.close(); } catch { }
    server = null;
  }

  return { start, stop };
}

module.exports = { createQlBridgeServer };