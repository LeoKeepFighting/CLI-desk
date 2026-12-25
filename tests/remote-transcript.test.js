'use strict';
// 记录视图（独立滚动需求）转录解析：会话 jsonl → [{role, text}]。
// 过滤 thinking/tool_result/sidechain/系统类型，截断长文，只留最后 500 条；
// readTranscript 大文件只读尾部 + mtime/size 缓存（37MB 级转录不能每次轮询全量重读）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscriptLines, readTranscript } = require('../src/remote-transcript.js');

const line = o => JSON.stringify(o);

test('user 字符串 content → user 条目', () => {
  const out = parseTranscriptLines([
    line({ type: 'user', isSidechain: false, message: { role: 'user', content: '帮我看看这个 bug' } }),
  ]);
  assert.deepEqual(out, [{ role: 'user', text: '帮我看看这个 bug' }]);
});

test('assistant 混合块：text 保留、tool_use 摘要成工具条目、thinking 丢弃', () => {
  const out = parseTranscriptLines([
    line({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'x'.repeat(50), signature: 's' },
      { type: 'text', text: '我先跑一下测试' },
      { type: 'tool_use', name: 'Bash', input: { command: 'npm test', description: '跑测试' } },
    ] } }),
  ]);
  assert.deepEqual(out, [
    { role: 'assistant', text: '我先跑一下测试' },
    { role: 'tool', text: 'Bash: npm test' },
  ]);
});

test('user 的 tool_result / image 块不当作说话内容', () => {
  const out = parseTranscriptLines([
    line({ type: 'user', isSidechain: false, message: { role: 'user', content: [ { type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'result noise' }] } ] } }),
    line({ type: 'user', isSidechain: false, message: { role: 'user', content: [ { type: 'text', text: '看这张图' }, { type: 'image', source: {} } ] } }),
  ]);
  assert.deepEqual(out, [{ role: 'user', text: '看这张图' }]);
});

test('sidechain、非 user/assistant 类型、坏行、空白一律跳过', () => {
  const out = parseTranscriptLines([
    '{bad json',
    line({ type: 'system', message: { content: 'sys' } }),
    line({ type: 'user', isSidechain: true, message: { role: 'user', content: 'sub-agent noise' } }),
    line({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub-agent reply' }] } }),
    line({ type: 'user', message: { role: 'user', content: '   ' } }),
    line({ type: 'user', message: { role: 'user', content: 'real question' } }),
  ]);
  assert.deepEqual(out, [{ role: 'user', text: 'real question' }]);
});

test('单条超 2000 字符截断并加省略号', () => {
  const out = parseTranscriptLines([
    line({ type: 'user', message: { role: 'user', content: 'a'.repeat(3000) } }),
  ]);
  assert.equal(out.length, 1);
  assert.ok(out[0].text.length <= 2001, 'len=' + out[0].text.length);
  assert.ok(out[0].text.endsWith('…'));
});

test('只保留最后 500 条', () => {
  const lines = [];
  for (let i = 0; i < 600; i++) lines.push(line({ type: 'user', message: { role: 'user', content: 'm' + i } }));
  const out = parseTranscriptLines(lines);
  assert.equal(out.length, 500);
  assert.equal(out[0].text, 'm100');
  assert.equal(out[499].text, 'm599');
});

test('readTranscript：不存在文件 → null；真实文件 → 条目；缓存命中同结果；内容变化重读', () => {
  assert.equal(readTranscript(path.join(os.tmpdir(), 'no-such-file-xyz.jsonl')), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-'));
  const f = path.join(dir, 's.jsonl');
  fs.writeFileSync(f, [
    line({ type: 'user', message: { role: 'user', content: 'first' } }),
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] } }),
  ].join('\n') + '\n');
  const a = readTranscript(f);
  assert.equal(a.length, 2);
  assert.deepEqual(readTranscript(f), a); // 未变化 → 缓存命中
  const later = new Date(Date.now() + 5000);
  fs.appendFileSync(f, line({ type: 'user', message: { role: 'user', content: 'second' } }) + '\n');
  fs.utimesSync(f, later, later);
  const b = readTranscript(f);
  assert.equal(b.length, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readTranscript 尾部读取：大文件只读 tailBytes，首行残缺被跳过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr2-'));
  const f = path.join(dir, 'big.jsonl');
  const arr = [];
  for (let i = 0; i < 10; i++) arr.push(line({ type: 'user', message: { role: 'user', content: 'msg' + i } }));
  fs.writeFileSync(f, arr.join('\n') + '\n{"type":"user","message":{"role":"user","cont'); // 末尾残缺行
  const full = readTranscript(f);
  assert.equal(full.length, 10); // 残缺尾行解析失败被跳过
  const tail = readTranscript(f, 120); // 只读最后 120 字节 → 首条残缺被跳过，剩完整行
  assert.ok(tail.length > 0 && tail.length < 10, 'tail=' + tail.length);
  assert.equal(tail[tail.length - 1].text, 'msg9');
  fs.rmSync(dir, { recursive: true, force: true });
});