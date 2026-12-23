'use strict';
// Clash Verge 的 mihomo 内核 API 客户端。
// Verge 关闭了 TCP 控制口(external-controller 置空,9097 拒连),只留命名管道:
//   服务模式:  \\.\pipe\verge-mihomo-production-<hash>
//   sidecar:  \\.\pipe\verge-mihomo-sidecar-release-<hash>
// 管道里说的是和 TCP 控制口一样的 HTTP 语义,所以这里手写 HTTP 帧走 net.connect(管道)。
// 只读/运行时控制(切节点、切模式、看连接);不碰 verge.yaml。
const fs = require('fs');
const net = require('net');
const path = require('path');

// 两种管道前缀都认(Verge 同一时刻只跑一种形态)
const PIPE_RE = /^verge-mihomo-/;
const PIPE_DIR = '\\\\.\\pipe\\';

// 在命名管道目录里找 mihomo 管道;返回完整路径(\\.\pipe\<name>),找不到返回 null
function findPipe(dir = PIPE_DIR) {
  try {
    const name = fs.readdirSync(dir).find(n => PIPE_RE.test(n));
    return name ? path.join(dir, name) : null;
  } catch { return null; }
}

function defaultConnector(pipePath) { return net.connect(pipePath); }

function createClashApi({ connector, pipeFinder, timeoutMs = 4000 } = {}) {
  const doConnect = connector || defaultConnector;
  const doFindPipe = pipeFinder || findPipe;

  function request(method, apiPath, body) {
    const pipe = doFindPipe();
    if (!pipe) return Promise.resolve({ ok: false, error: 'mihomo 管道未找到(Clash Verge 在跑吗?)' });
    return new Promise(resolve => {
      let sock;
      try { sock = doConnect(pipe); } catch (e) { return resolve({ ok: false, error: String((e && e.message) || e) }); }
      let buf = '';
      let settled = false;
      const done = r => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { }
        resolve(r);
      };
      const timer = setTimeout(() => done({ ok: false, error: 'timeout' }), timeoutMs);
      sock.on('connect', () => {
        const bodyStr = body != null ? JSON.stringify(body) : null;
        const hs = ['Host: localhost', 'Connection: close'];
        if (bodyStr) hs.push('Content-Type: application/json', 'Content-Length: ' + Buffer.byteLength(bodyStr));
        sock.write(`${method} ${apiPath} HTTP/1.1\r\n${hs.join('\r\n')}\r\n\r\n${bodyStr || ''}`);
      });
      sock.on('data', d => { buf += d; });
      sock.on('error', e => done({ ok: false, error: String((e && e.message) || e) }));
      sock.on('close', () => {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) return done({ ok: false, error: '响应格式错误' });
        const head = buf.slice(0, sep);
        const hm = head.match(/^HTTP\/[\d.]+ (\d+)/);
        if (!hm) return done({ ok: false, error: '响应格式错误' });
        const status = +hm[1];
        // 大响应(如 /proxies)是 chunked 编码,按块解开
        let raw = buf.slice(sep + 4);
        if (/transfer-encoding:\s*chunked/i.test(head)) {
          let out = '', pos = 0;
          while (pos < raw.length) {
            const nl = raw.indexOf('\r\n', pos);
            if (nl < 0) break;
            const size = parseInt(raw.slice(pos, nl), 16);
            if (!size || Number.isNaN(size)) break;
            out += raw.substr(nl + 2, size);
            pos = nl + 2 + size + 2; // 跳过块尾 CRLF
          }
          raw = out;
        }
        let data;
        try { data = JSON.parse(raw); }
        catch {
          // mihomo 的 chunk 尺寸偶尔和实际字节对不上(实测 /proxies 声明 0x2417 实到 8345),
          // 兜底:截首个 { 到最后一个 } 再解;再不行就原样给上层
          const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
          if (s >= 0 && e > s) { try { data = JSON.parse(raw.slice(s, e + 1)); } catch { data = raw; } }
          else data = raw;
        }
        if (status < 200 || status >= 300) return done({ ok: false, status, error: 'HTTP ' + status, data });
        done({ ok: true, status, data });
      });
    });
  }

  return { request, findPipe: doFindPipe };
}

module.exports = { createClashApi, findPipe, PIPE_RE };