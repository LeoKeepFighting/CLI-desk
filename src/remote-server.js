'use strict';
// 手机远程 sidecar（计划 Task 4/5/6）：HTTP REST + Bearer 鉴权 + 静态直出 + WS 流。
// 无 Electron 依赖（工厂模式照 ql-bridge.js）；会话能力全部经注入的 ctx 进来：
//   ctx = { listSessions, listProjects, createSession, replay, writeInput, hasSession }
// WS 协议见 Task 5；静态直出见 Task 6（固定映射表，无用户输入拼路径）。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const MAX_BODY = 64 * 1024;
// 静态直出（Task 6）：固定映射表，路径全是常量，天然免穿越；不需要 token。
const PWA_DIR = path.join(__dirname, 'remote-pwa');
const NM_DIR = path.join(__dirname, '..', 'node_modules');
const STATIC = new Map([
  ['/', { file: path.join(PWA_DIR, 'index.html'), type: 'text/html; charset=utf-8' }],
  ['/app.js', { file: path.join(PWA_DIR, 'app.js'), type: 'text/javascript; charset=utf-8' }],
  ['/style.css', { file: path.join(PWA_DIR, 'style.css'), type: 'text/css; charset=utf-8' }],
  ['/manifest.webmanifest', { file: path.join(PWA_DIR, 'manifest.webmanifest'), type: 'application/manifest+json; charset=utf-8' }],
  ['/vendor/xterm/xterm.js', { file: path.join(NM_DIR, '@xterm/xterm/lib/xterm.js'), type: 'text/javascript; charset=utf-8' }],
  ['/vendor/xterm/xterm.css', { file: path.join(NM_DIR, '@xterm/xterm/css/xterm.css'), type: 'text/css; charset=utf-8' }],
  ['/vendor/xterm/addon-fit.js', { file: path.join(NM_DIR, '@xterm/addon-fit/lib/addon-fit.js'), type: 'text/javascript; charset=utf-8' }],
]);

function createRemoteServer({ host, port, getToken, ctx, log = () => {} }) {
  let srv = null;
  const wss = new WebSocketServer({ noServer: true });
  wss.on('error', e => log('wss error: ' + ((e && e.message) || e)));
  const subs = new Map(); // termId -> Set<ws>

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
    if (method === 'POST' && pathname === '/api/resume') {
      const raw = await readBody(req, res);
      if (raw === null) return; // 已应答（413 或连接错）
      let obj;
      try { obj = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad json body' }); }
      const sessionId = obj && typeof obj.sessionId === 'string' ? obj.sessionId : null;
      if (!sessionId) return send(res, 400, { error: 'sessionId required' });
      try {
        const r = await ctx.resumeSession(sessionId); // 已在跑的会话 ctx 直接回原 termId；没在跑的由 ctx 拉起
        if (!r || !r.termId) return send(res, 404, { error: 'unknown session' });
        return send(res, 200, { termId: r.termId });
      } catch (e) {
        return send(res, 500, { error: String((e && e.message) || e) });
      }
    }
    if (method === 'GET' && pathname === '/api/transcript') {
      // 记录视图（独立滚动需求）：termId → 会话 jsonl 转录条目，手机原生滚动纯本地，零发终端。
      // ctx.getTranscript 返回 null → 404（会话未知）；空数组 → 200（新会话还没落盘，暂无记录）。
      let sp = null;
      try { sp = new URL(req.url, 'http://localhost').searchParams; } catch { }
      const termId = sp && sp.get('termId');
      if (!termId) return send(res, 400, { error: 'termId required' });
      try {
        const entries = ctx.getTranscript ? ctx.getTranscript(termId) : null;
        if (!entries) return send(res, 404, { error: 'unknown session' });
        return send(res, 200, { entries });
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
    const st = STATIC.get(pathname); // 固定表命中 → 静态直出（先于 /api 分发，不需要 token）
    if (st) {
      return fs.readFile(st.file, (err, buf) => {
        if (err) return send(res, 500, { error: 'static read failed' });
        // no-store：PWA 迭代期手机浏览器必须拿最新（无缓存头时启发式缓存可能喂旧 JS/CSS，验收误判）；局域网代价可忽略
        res.writeHead(200, { 'Content-Type': st.type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        res.end(buf);
      });
    }
    if (!pathname.startsWith('/api/')) {
      return send(res, 404, { error: 'not found' });
    }
    handleApi(req, res, pathname).catch(e => send(res, 500, { error: String((e && e.message) || e) }));
  }

  function start() {
    return new Promise((resolve, reject) => {
      const server = http.createServer(handler); // 每次 start 新建：stop 后可再 start
      server.on('upgrade', onUpgrade);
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
      // 先踢 WS 客户端：升级后的 socket 脱离 http server 的连接跟踪，
      // close/closeAllConnections 都管不到它，close 回调会永远等（实测挂死）
      for (const ws of [...wss.clients]) { try { ws.terminate(); } catch { } }
      try { s.close(() => resolve()); } catch { resolve(); }
      // fetch 的 keep-alive 连接会让 close 回调迟迟不来：主动清场
      try { if (s.closeAllConnections) s.closeAllConnections(); } catch { }
      // 兜底：2s 内没关干净也放行（测试/teardown 不因残留句柄挂死）
      setTimeout(() => resolve(), 2000).unref();
    });
  }

  // ---------- WS 层（Task 5） ----------
  // 协议：升级路径 /ws?termId=<id>&k=<token>。k 不对 → 401；termId 未知 → 404（都在升级前拒）。
  // 连接后：文本帧 {"t":"size","cols","rows"}（ctx.getSessionSize 有值才发；必须早于回放——
  // 手机要先按会话真实尺寸摆好终端再收流，否则桌面宽度的流在窄视口里错位，验收#5）→
  // 二进制帧发回放（非空才发）→ 文本帧 {"t":"ready"} → 之后广播实时二进制帧。
  // 会话尺寸变化（桌面窗口缩放）时经 broadcastSize 发同款 size 帧。
  // 客户端→服务端只认文本 JSON {"t":"input","data":string} → ctx.writeInput；其他一律忽略。
  // 没有 scroll 消息（独立滚动需求）：历史阅读走「记录」视图（GET /api/transcript，手机纯本地滚动）。

  function subscribe(termId, ws) {
    if (!subs.has(termId)) subs.set(termId, new Set());
    subs.get(termId).add(ws);
  }
  function unsubscribe(termId, ws) {
    const set = subs.get(termId);
    if (!set) return;
    set.delete(ws);
    if (!set.size) subs.delete(termId); // 死连接清订阅，防泄漏
  }

  function refuse(socket, code, text) {
    try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { }
    try { socket.destroy(); } catch { }
  }

  function onUpgrade(req, socket, head) {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch { return refuse(socket, 400, 'bad request'); }
    if (u.pathname !== '/ws') return refuse(socket, 404, 'not found');
    const k = u.searchParams.get('k');
    if (k !== getToken()) return refuse(socket, 401, 'unauthorized'); // 先 k 后 termId（守卫顺序有测试）
    const termId = u.searchParams.get('termId') || '';
    if (!ctx.hasSession(termId)) return refuse(socket, 404, 'unknown session');
    wss.handleUpgrade(req, socket, head, ws => {
      subscribe(termId, ws);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let m;
        try { m = JSON.parse(String(data)); } catch { return; }
        if (m && m.t === 'input' && typeof m.data === 'string') {
          try { ctx.writeInput(termId, m.data); } catch (e) { log('writeInput err: ' + ((e && e.message) || e)); }
        }
        // 其余一律忽略。刻意没有 scroll 消息（独立滚动需求）：手机滑动只滚本地「记录」视图
        // （GET /api/transcript），不再作用于共享 TUI 视图——否则手机与桌面会一起滚动。
      });
      ws.on('close', () => unsubscribe(termId, ws));
      ws.on('error', () => { });
      try {
        let sz = null;
        try { if (ctx.getSessionSize) sz = ctx.getSessionSize(termId); } catch (e) { log('getSessionSize err: ' + ((e && e.message) || e)); }
        if (sz && sz.cols > 0 && sz.rows > 0) ws.send(JSON.stringify({ t: 'size', cols: sz.cols, rows: sz.rows }));
        const hist = ctx.replay(termId);
        if (hist) ws.send(Buffer.from(hist, 'utf8'));
        ws.send(JSON.stringify({ t: 'ready' }));
      } catch (e) { log('replay err: ' + ((e && e.message) || e)); }
    });
  }

  function broadcast(termId, data) {
    const set = subs.get(termId);
    if (!set) return;
    const buf = Buffer.from(String(data), 'utf8');
    for (const ws of set) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try { ws.send(buf); } catch { set.delete(ws); }
    }
  }

  // 会话尺寸变化（桌面窗口缩放）→ 通知订阅者重摆终端字号（验收#5）
  function broadcastSize(termId, cols, rows) {
    const set = subs.get(termId);
    if (!set) return;
    const frame = JSON.stringify({ t: 'size', cols, rows });
    for (const ws of set) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try { ws.send(frame); } catch { }
    }
  }

  function closeSession(termId, exitCode) {
    const set = subs.get(termId);
    if (!set) return;
    const frame = JSON.stringify({ t: 'exit', code: exitCode });
    for (const ws of set) {
      if (ws.readyState === WebSocket.OPEN) { try { ws.send(frame); } catch { } }
      try { ws.close(1000); } catch { }
    }
    subs.delete(termId);
  }

  function kickAll(reason) {
    for (const set of subs.values()) {
      for (const ws of set) {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ t: 'kicked', reason: String(reason || '') })); } catch { }
        }
        try { ws.close(4001); } catch { }
      }
    }
    subs.clear();
  }

  return { start, stop, broadcast, broadcastSize, closeSession, kickAll };
}

module.exports = { createRemoteServer };