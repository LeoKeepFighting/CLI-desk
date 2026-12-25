'use strict';
// 记录视图（独立滚动需求）转录解析：会话 jsonl → [{role, text}]。
// 数据源与桌面左侧列表同一批文件（scanner.PROJECTS_DIR/*/<sessionId>.jsonl）：
// 手机「记录」视图渲染它，原生滚动纯本地，与终端（TUI 共享视图）完全解耦。
// 大文件（实测单会话 37MB）默认只读尾部；mtime+size 缓存避免轮询重复全量读。
const fs = require('fs');

const TAIL_BYTES = 6 * 1024 * 1024; // 只读最后 6MB——对 500 条上限而言历史绰绰有余
const MAX_ENTRIES = 500;            // 只回最后 500 条（响应体上限 ~1MB，局域网足够）
const MAX_TEXT = 2000;              // 单条文本截断
const MAX_TOOL_BRIEF = 120;         // 工具条目摘要截断

function clip(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function toolBrief(input) {
  if (!input || typeof input !== 'object') return '';
  for (const v of Object.values(input)) {
    if (typeof v === 'string' && v.trim()) return clip(v.trim(), MAX_TOOL_BRIEF);
  }
  try { return clip(JSON.stringify(input), MAX_TOOL_BRIEF); } catch (e) { return ''; }
}

// lines: jsonl 字符串数组 → [{role:'user'|'assistant'|'tool', text}]（纯函数，无 IO）
function parseTranscriptLines(lines) {
  const out = [];
  const push = (role, text) => {
    text = String(text == null ? '' : text).trim();
    if (!text) return;
    out.push({ role, text: clip(text, MAX_TEXT) });
  };
  for (const l of lines) {
    let o;
    try { o = JSON.parse(l); } catch (e) { continue; } // 坏行/残缺行跳过
    if (!o || o.isSidechain) continue;                 // 子代理对话不进主转录
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const c = o.message && o.message.content;
    if (typeof c === 'string') { push(o.type, c); continue; }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') push(o.type, b.text);
      else if (b.type === 'tool_use' && o.type === 'assistant') {
        const brief = toolBrief(b.input);
        const name = b.name ? String(b.name) : '';
        if (name) push('tool', brief ? name + ': ' + brief : name);
      }
      // thinking / tool_result / image 等一律不取——转录只呈现对话正文与工具动作摘要
    }
  }
  return out.length > MAX_ENTRIES ? out.slice(-MAX_ENTRIES) : out;
}

const cache = new Map(); // key: file|tailBytes → { mtimeMs, size, entries }

// file: jsonl 路径；tailBytes 可覆盖（测试用）。读不到/解析炸 → null（调用方映射 404）。
function readTranscript(file, tailBytes) {
  const tail = tailBytes > 0 ? tailBytes : TAIL_BYTES;
  const key = file + '|' + tail;
  let st;
  try { st = fs.statSync(file); } catch (e) { cache.delete(key); return null; }
  const hit = cache.get(key);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.entries;
  let entries;
  try {
    let text;
    if (st.size > tail) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(tail);
        fs.readSync(fd, buf, 0, tail, st.size - tail);
        text = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1); // 窗口首条可能残缺，丢掉
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
    entries = parseTranscriptLines(text.split('\n').filter(Boolean));
  } catch (e) {
    return null;
  }
  cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

module.exports = { parseTranscriptLines, readTranscript };