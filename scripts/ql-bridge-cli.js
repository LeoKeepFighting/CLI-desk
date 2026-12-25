#!/usr/bin/env node
'use strict';
// 速览接管桥 CLI（计划② Task 1）：agent 侧入口。
// 用法：node scripts/ql-bridge-cli.js <cmd.dot.path> [--key value]...
// --key value 聚合成 args（值以 {/[ 开头、或为数字/true/false/null 时 JSON.parse；同键重复→数组）。
// termId 自动附带 process.env.CLI_DESK_TERM_ID；管道名可用 QL_BRIDGE_PIPE 覆盖（测试/smoke）。
// 成功：stdout 打印 data 的紧凑 JSON、exit 0；失败：stderr 打印原因、exit 1；用法错 exit 2。
const net = require('net');
const fs = require('fs');

const PIPE_DIR = '\\\\.\\pipe\\';
const pipeName = process.env.QL_BRIDGE_PIPE || 'cli-desk-ql-bridge';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    let val = 'true';
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) val = argv[++i];
    if (/^[[{]/.test(val) || /^-?\d+(\.\d+)?$/.test(val) || val === 'true' || val === 'false' || val === 'null') {
      try { val = JSON.parse(val); } catch { /* 保持字符串 */ }
    }
    if (key in args) args[key] = Array.isArray(args[key]) ? args[key].concat(val) : [args[key], val];
    else args[key] = val;
  }
  return args;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd) {
    console.error('用法: ql-bridge-cli.js <cmd> [--key value]...（如 task.create --name 验收）');
    process.exit(2);
  }
  const args = parseArgs(argv.slice(1));
  const body = JSON.stringify({ args, termId: process.env.CLI_DESK_TERM_ID || undefined });

  let pipePath;
  try {
    const found = fs.readdirSync(PIPE_DIR).find(n => n === pipeName);
    if (!found) { console.error('桥不可用（cli-desk 在跑吗?）'); process.exit(1); }
    pipePath = PIPE_DIR + found;
  } catch {
    console.error('桥不可用（cli-desk 在跑吗?）');
    process.exit(1);
  }

  const sock = net.connect(pipePath);
  let buf = '';
  let settled = false;
  const timer = setTimeout(() => finish(1, '桥响应超时'), 30000); // 30s：navigate 等导航提交可能超 10s（验收实测），客户端先放弃会造成"假失败"
  function finish(code, text) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { sock.destroy(); } catch { }
    if (text != null) process.stderr.write(text + '\n');
    process.exitCode = code;
  }
  sock.on('connect', () => {
    sock.write(`POST /api/${cmd} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  });
  sock.on('data', d => { buf += d; });
  sock.on('error', e => finish(1, '桥连接失败: ' + String((e && e.message) || e)));
  sock.on('close', () => {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep < 0) return finish(1, '桥响应格式错误');
    let r;
    try { r = JSON.parse(buf.slice(sep + 4)); } catch { return finish(1, '桥响应非 JSON'); }
    if (r && r.ok) {
      process.stdout.write(JSON.stringify(r.data != null ? r.data : r) + '\n');
      finish(0);
    } else {
      finish(1, '桥错误: ' + String((r && r.error) || '未知'));
    }
  });
}

main();