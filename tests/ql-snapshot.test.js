'use strict';
// 快照格式化器单测（计划② Task 3）。规则全集：E:\Workstation\docs\knowledge\rea-ledger.md「行为差分」节。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { formatSnapshot, normalizeAxTree, createQlSnapshot, ROLE_TOKEN_MAP } = require('../src/ql-snapshot');

// ---- 测试辅助：由 spec 树构造拍平 nodes（formatter 的输入形状）----
let nid = 0;
function mkNodes(spec) {
  const nodes = [];
  (function build(s, parent) {
    const n = {
      nodeId: ++nid, role: s.role, name: s.name || '', value: s.value || '',
      ignored: !!s.ignored, attrs: s.attrs || null, backendNodeId: s.backendNodeId,
      childIds: [], parent: parent ? parent.nodeId : null,
    };
    nodes.push(n);
    for (const c of s.children || []) n.childIds.push(build(c, n).nodeId);
    return n;
  })(spec, null);
  return nodes;
}
const fmt = (spec, opts = {}) => formatSnapshot({ label: 'p1', title: 'T', nodes: mkNodes(spec), refBase: 0, ...opts });

test('头部行 [p1 "标题"] 与 root 零缩进、子层 +2 空格', () => {
  const { text } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [{ role: 'paragraph', name: '', children: [{ role: 'StaticText', name: 'hi' }] }],
  });
  const lines = text.split('\n');
  assert.strictEqual(lines[0], '[p1 "T"]');
  assert.strictEqual(lines[1], 'root');
  assert.strictEqual(lines[2], '  paragraph');
  assert.strictEqual(lines[3], '    text "hi"');
});

test('token 映射表逐角色（表驱动）', () => {
  const cases = [
    ['Iframe', 'iframe'], ['link', 'anchor'], ['button', 'button'], ['heading', 'heading'],
    ['paragraph', 'paragraph'], ['image', 'image'], ['Canvas', 'canvas'], ['video', 'video'],
    ['form', 'form'], ['textbox', 'textbox'], ['checkbox', 'checkbox'], ['radio', 'radio'],
    ['combobox', 'combobox'], ['listbox', 'listbox'], ['searchbox', 'searchbox'],
    ['spinbutton', 'spinbutton'], ['output', 'output'], ['table', 'table'], ['row', 'table_row'],
    ['cell', 'table_cell'], ['columnheader', 'table_cell'], ['rowheader', 'table_cell'],
    ['list', 'unordered_list'], ['listitem', 'list_item'], ['dialog', 'dialog_modal'],
    ['SVGRoot', 'svg_root'], ['math', 'math'], ['group', 'group'],
  ];
  for (const [role, token] of cases) {
    assert.strictEqual(ROLE_TOKEN_MAP[role], token, `map ${role}`);
    const { text } = fmt({ role: 'RootWebArea', name: 'T', children: [{ role, name: '' }] });
    const emitted = text.split('\n').some(l => l === '  ' + token || l.startsWith('  ' + token + ' '));
    assert.ok(emitted, `emit ${role}→${token}: ${text}`);
  }
});

test('text 叶：多语/含引号原样、不截断（>200 字符照发）', () => {
  const long = '字'.repeat(250);
  const { text } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [
      { role: 'paragraph', name: '', children: [{ role: 'StaticText', name: long }] },
      { role: 'paragraph', name: '', children: [{ role: 'StaticText', name: '他说"好"，مرحبا' }] },
    ],
  });
  assert.ok(text.includes('text "' + long + '"'), '不截断');
  assert.ok(!text.includes('...'), '无省略号');
  assert.ok(text.includes('text "他说"好"，مرحبا"'), '引号/多语原样');
});

test('ref 仅交互节点、顺序计数、refBase 续接递增', () => {
  const spec = {
    role: 'RootWebArea', name: 'T',
    children: [
      { role: 'button', name: 'B' },
      { role: 'paragraph', name: '', children: [{ role: 'StaticText', name: 'p' }] },
      { role: 'textbox', name: 'q', attrs: { tag: 'input', name: 'q' } },
      { role: 'link', name: 'L', attrs: { tag: 'a', href: 'https://x/' } },
      { role: 'heading', name: 'H' },
    ],
  };
  const r1 = fmt(spec, { refBase: 5 });
  assert.match(r1.text, /button \[ref=6,/);
  assert.match(r1.text, /textbox \[ref=7,/);
  assert.match(r1.text, /anchor \[ref=8,/);
  assert.ok(!/paragraph \[ref=/.test(r1.text) && !/heading \[ref=/.test(r1.text), '非交互无 ref');
  assert.strictEqual(r1.nextRefBase, 8, 'nextRefBase=最后使用号（6,7,8 → 8）');
  const r2 = fmt(spec, { refBase: r1.nextRefBase });
  assert.match(r2.text, /button \[ref=9,/);
});

test('loc= 三形态：button role:、表单控件 css:（name 属性优先）、anchor href:', () => {
  const { text } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [
      { role: 'button', name: 'Click me' },
      { role: 'textbox', name: 'Search', attrs: { tag: 'textarea', name: 'ta' } },
      { role: 'combobox', name: '', attrs: { tag: 'select', name: 's' } },
      { role: 'link', name: 'L', attrs: { tag: 'a', href: 'https://x/' } },
    ],
  });
  assert.ok(text.includes('loc=role:button[name="Click me"]'), text);
  assert.ok(text.includes('loc=css:textarea[name="ta"]'), 'css tag 用真实 tag、name 属性优先: ' + text);
  assert.ok(text.includes('loc=css:select[name="s"]'), text);
  assert.ok(text.includes('loc=href:https://x/'), text);
});

test('url= 注解：anchor href / iframe src / srcdoc', () => {
  const { text } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [
      { role: 'link', name: 'L', attrs: { tag: 'a', href: 'https://x/' } },
      { role: 'Iframe', name: '', attrs: { tag: 'iframe', src: 'https://y/' } },
      { role: 'Iframe', name: '', attrs: { tag: 'iframe', srcdoc: '<html></html>' } },
    ],
  });
  assert.ok(text.includes('url=https://x/'), text);
  assert.ok(text.includes('url=https://y/'), text);
  assert.ok(text.includes('url=about:srcdoc'), 'srcdoc iframe → about:srcdoc: ' + text);
});

test('iframe 内联嵌套 root 子树（full_page）', () => {
  const { text } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [{
      role: 'Iframe', name: '', attrs: { tag: 'iframe', src: 'about:srcdoc', srcdoc: 'x' },
      children: [{
        role: 'RootWebArea', name: 'inner',
        children: [{ role: 'paragraph', name: '', children: [{ role: 'StaticText', name: 'inner para' }] }],
      }],
    }],
  });
  const lines = text.split('\n');
  const iIframe = lines.findIndex(l => l.startsWith('  iframe'));
  assert.ok(iIframe >= 0);
  assert.strictEqual(lines[iIframe + 1], '    root');
  assert.strictEqual(lines[iIframe + 2], '      paragraph');
  assert.strictEqual(lines[iIframe + 3], '        text "inner para"');
});

test('ignored 节点不进树；空 textbox 无 text 子行；placeholder 合成 text 子行', () => {
  const { text } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [
      { role: 'paragraph', name: '', ignored: true, children: [{ role: 'StaticText', name: 'hidden', ignored: true }] },
      { role: 'textbox', name: '', attrs: { tag: 'input', name: 'q' } },
    ],
  });
  assert.ok(!text.includes('hidden'), 'ignored 子树缺席');
  assert.ok(!/text "/.test(text), '空 textbox 无 text 子行: ' + text);
  const { text: text2 } = fmt({
    role: 'RootWebArea', name: 'T',
    children: [{ role: 'textbox', name: 'Search', attrs: { tag: 'input', name: 'p' } }],
  });
  assert.ok(text2.includes('text "Search"'), 'name 合成 text 子行: ' + text2);
});

test('subtree scope：root=@ref 输出该子树+头部；locator root 可解析；非法 root 抛定格文案', () => {
  const spec = {
    role: 'RootWebArea', name: 'T',
    children: [
      { role: 'paragraph', name: '', children: [{ role: 'StaticText', name: 'before' }] },
      { role: 'button', name: 'B' },
    ],
  };
  // 先拍一次全量拿 refs（同一棵树：prevRefs 的 nodeId 才能解析）
  const nodes = mkNodes(spec);
  const full = formatSnapshot({ label: 'p1', title: 'T', nodes, refBase: 0 });
  const btnRef = [...full.refs.keys()][0];
  const sub = formatSnapshot({ label: 'p1', title: 'T', nodes, refBase: 0, scope: 'subtree', root: '@' + btnRef, prevRefs: full.refs });
  const sLines = sub.text.split('\n');
  assert.strictEqual(sLines[0], '[p1 "T"]', 'subtree 也带头部');
  assert.ok(sLines.some(l => l.startsWith('button')), '子树根为 button');
  assert.ok(!sub.text.includes('before'), '子树外内容缺席');
  // locator root
  const sub2 = formatSnapshot({ label: 'p1', title: 'T', nodes: mkNodes(spec), refBase: 0, scope: 'subtree', root: 'role:button[name="B"]' });
  assert.ok(!sub2.text.includes('before'));
  // 非法 root
  assert.throws(() => formatSnapshot({ label: 'p1', title: 'T', nodes: mkNodes(spec), refBase: 0, scope: 'subtree', root: '@99', prevRefs: full.refs }),
    /subtree scope requires root to be a snapshot ref such as @21 or a unique locator/);
});

test('golden：round-01 example.com VIEWPORT 段逐字节对齐', () => {
  const fx = fs.readFileSync(path.join(__dirname, 'fixtures', 'ego-snapshot', 'round-01.txt'), 'utf8');
  const section = fx.split('=== VIEWPORT SNAPSHOT ===')[1].split('=== FULL PAGE SNAPSHOT ===')[0];
  // 去行尾空白与空行；CLI 状态行（`[N "snapshot-re-sampling" …]`）不在 body 内
  const expLines = section.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l !== '' && !/^\[\d+ "/.test(l));
  const expected = expLines.join('\n');
  // 节点 fixture 的文本内容从语料解析（手抄多语易漂移；文本原样透传由前一条测试独立钉住，
  // 本条钉住结构：缩进/token/注解顺序/ref 编号/段落次序，仍逐字节比对）
  const am = /loc=href:(.*), url=(.*)\]/.exec(expLines.find(l => l.startsWith('  anchor')));
  assert.ok(am, 'anchor 行含 loc/url');
  const children = [{ role: 'SVGRoot', name: '' }];
  let cur = null;
  for (const l of expLines.slice(2)) { // 跳过头部行与 root 行
    if (l === '  paragraph') { cur = { role: 'paragraph', name: '', children: [] }; children.push(cur); }
    else if (l.startsWith('  anchor')) { cur = { role: 'link', name: '', attrs: { tag: 'a', href: am[1] }, children: [] }; children.push(cur); }
    else if (/^ {4}text "/.test(l) && cur) cur.children.push({ role: 'StaticText', name: l.slice(10, -1) });
  }
  const { text } = formatSnapshot({
    label: 'p1', title: 'Example Domain',
    nodes: mkNodes({ role: 'RootWebArea', name: 'Example Domain', children }),
    refBase: 0,
  });
  assert.strictEqual(text, expected);
});

test('normalizeAxTree：getFullAXTree 原始形状 → 拍平 nodes（parent/childIds 关系保持）', () => {
  const raw = {
    nodes: [
      { nodeId: 1, role: { value: 'RootWebArea' }, name: { value: 'T' }, ignored: false, childIds: [2, 3] },
      { nodeId: 2, role: { value: 'button' }, name: { value: 'B' }, ignored: false, backendNodeId: 10, childIds: [] },
      { nodeId: 3, role: { value: 'StaticText' }, name: { value: 's' }, ignored: false, backendNodeId: 11, childIds: [] },
    ],
  };
  const nodes = normalizeAxTree(raw.nodes);
  assert.strictEqual(nodes.length, 3);
  const byId = Object.fromEntries(nodes.map(n => [n.nodeId, n]));
  assert.strictEqual(byId[1].role, 'RootWebArea');
  assert.strictEqual(byId[1].parent, null);
  assert.deepStrictEqual(byId[1].childIds, [2, 3]);
  assert.strictEqual(byId[2].parent, 1);
  assert.strictEqual(byId[2].backendNodeId, 10);
  assert.strictEqual(byId[3].name, 's');
});

test('createQlSnapshot 状态：invalidate 清 refs 但保留 refBase 计数（导航后新快照 ref 续接递增）', async () => {
  const axTree = {
    nodes: [
      { nodeId: 1, role: { value: 'RootWebArea' }, name: { value: 'T' }, ignored: false, childIds: [2] },
      { nodeId: 2, role: { value: 'button' }, name: { value: 'B' }, ignored: false, backendNodeId: 10, childIds: [] },
    ],
  };
  const calls = [];
  const cdp = {
    attach: () => { }, detach: () => { },
    send: async (tab, method, params) => {
      calls.push(method);
      if (method === 'Accessibility.getFullAXTree') return axTree;
      if (method === 'DOM.describeNode') return { node: { nodeName: 'BUTTON', attributes: [] } };
      return {};
    },
  };
  const s = createQlSnapshot({ getWebContents: () => ({ getTitle: () => 'T' }), cdp });
  const r1 = await s.snapshot('tab1', { label: 'p1' });
  assert.ok(r1.text.includes('[p1 "T"]'));
  assert.ok(r1.text.includes('button [ref=1,'));
  assert.strictEqual(s.refBase('tab1'), 1, 'refBase=最后使用号');
  s.invalidate('tab1');
  assert.ok(!s.refMap('tab1') || s.refMap('tab1').size === 0, 'invalidate 清 refs');
  const r2 = await s.snapshot('tab1', { label: 'p1' });
  assert.ok(r2.text.includes('button [ref=2,'), 'refBase 续接: ' + r2.text);
});