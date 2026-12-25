'use strict';
// 手机远程 sidecar（计划 Task 4/5/6）：HTTP REST + Bearer 鉴权 + 静态直出 + WS 流。
// 无 Electron 依赖（工厂模式照 ql-bridge.js）；会话能力全部经注入的 ctx 进来：
//   ctx = { listSessions, listProjects, createSession, replay, writeInput, hasSession }
// WS 协议见 Task 5；本文件当前 broadcast/closeSession/kickAll 为 no-op 占位。
const http = require('node:http');

const MAX_BODY = 64 * 1024;

function createRemoteServer({ host, port, getToken, ctx, log = () => {} }) {
  let srv = null;

  function send(res, code, obj) {
    try {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    } catch (e) { log('send err: ' + ((e && e.message) || e)); }
  }

  // 收 POST body：超 64KB → 413 并断连（resolve(null) 表示"已应答，调用方直接 return"）
  function readBody(req, res) {
    return new Promise(resolve => {
      const chunks = [];
      let total = 0, done = false;
      req.on('data', d => {
        if (done) return;
        total += d.length;
        if (total > MAX_BODY) {
          done = true;
          send(res, 413, { error: 'body too large' });
          req.destroy();
          resolve(null);
          return;
        }
        chunks.push(d);
      });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
      req.on('error', () => { if (!done) { done = true; resolve(null); } });
    });
  }

  async function handleApi(req, res, pathname) {
    const method = req.method;
    // 鉴权：所有 /api/* 一律 Bearer（Task 5 的 WS 用 ?k= query，浏览器 WS 设不了头）
    if (req.headers.authorization !== 'Bearer ' + getToken()) {
      return send(res, 401, { error: 'unauthorized' });
    }
    if (method === 'GET' && pathname === '/api/sessions') {
      return send(res, 200, { sessions: ctx.listSessions() });
    }
    if (method === 'GET' && pathname === '/api/projects') {
      return send(res, 200, { projects: ctx.listProjects() });
    }
    if (method === 'POST' && pathname === '/api/sessions') {
      const raw = await readBody(req, res);
      if (raw === null) return; // 已应答（413 或连接错）
      let obj;
      try { obj = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad json body' }); }
      const cwd = obj && typeof obj.cwd === 'string' ? obj.cwd : null;
      if (!cwd) return send(res, 400, { error: 'cwd required' });
      const prompt = obj && typeof obj.prompt === 'string' ? obj.prompt : undefined;
      try {
        const r = await ctx.createSession(cwd, prompt); // await：同步/异步 ctx 实现都接得住
        return send(res, 200, { termId: r && r.termId });
      } catch (e) {
        return send(res, 500, { error: String((e && e.message) || e) });
      }
    }
    const m = /^\/api\/scrollback\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && m) {
      const termId = decodeURIComponent(m[1]);
      if (!ctx.hasSession(termId)) return send(res, 404, { error: 'unknown session' });
      return send(res, 200, { data: ctx.replay(termId) });
    }
    return send(res, 404, { error: 'not found' });
  }

  function handler(req, res) {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { }
    if (!pathname.startsWith('/api/')) {
      // Task 6 的静态直出挂在这里；当前非 /api 一律 404
      return send(res, 404, { error: 'not found' });
    }
    handleApi(req, res, pathname).catch(e => send(res, 500, { error: String((e && e.message) || e) }));
  }

  function start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer(handler); // 每次 start 新建：stop 后可再 start
      srv = server;
      const onErr = e => { if (srv === server) srv = null; reject(e); };
      server.once('error', onErr);
      server.listen(port, host, () => {
        server.removeListener('error', onErr);
        server.on('error', e => log('server error: ' + ((e && e.message) || e)));
        const a = server.address(); // port:0 时拿真实端口
        resolve(`http://${host}:${a.port}/`);
      });
    });
  }

  function stop() {
    return new Promise(resolve => {
      if (!srv) return resolve();
      const s = srv;
      srv = null;
      try { s.close(() => resolve()); } catch { resolve(); }
      // fetch 的 keep-alive 连接会让 close 回调迟迟不来：主动清场
      try { if (s.closeAllConnections) s.closeAllConnections(); } catch { }
    });
  }

  // Task 5 实装（先占位保证返回对象形状完整）
  function broadcast() { }
  function closeSession() { }
  function kickAll() { }

  return { start, stop, broadcast, closeSession, kickAll };
}

module.exports = { createRemoteServer };