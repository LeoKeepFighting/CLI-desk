'use strict';
// 快照格式化器（计划② Task 3）：AX 树 → ego 兼容的 snapshot 文本。
// 规则全集见 E:\Workstation\docs\knowledge\rea-ledger.md「行为差分」节；黄金语料在 tests/fixtures/ego-snapshot/。
//
// 三个出口：
//   normalizeAxTree(rawNodes)                 — CDP getFullAXTree 原始节点 → 拍平 nodes（parent 由 childIds 推导）
//   formatSnapshot({label,title,nodes,…})     — 纯函数：nodes → {text, refs, nextRefBase}
//   createQlSnapshot({getWebContents, cdp})   — 有状态：取树、补 DOM 属性、管 refBase/refs（invalidate 保 refBase）

// CDP role.value → ego token。未映射的可见节点（generic 等）不发产行、只递归子层（透明容器）。
const ROLE_TOKEN_MAP = {
  RootWebArea: 'root',
  Iframe: 'iframe',
  link: 'anchor',
  button: 'button',
  StaticText: 'text',
  heading: 'heading',
  paragraph: 'paragraph',
  image: 'image',
  Canvas: 'canvas',
  video: 'video',
  form: 'form',
  textbox: 'textbox',
  checkbox: 'checkbox',
  radio: 'radio',
  combobox: 'combobox',
  listbox: 'listbox',
  searchbox: 'searchbox',
  spinbutton: 'spinbutton',
  output: 'output',
  table: 'table',
  row: 'table_row',
  cell: 'table_cell',
  columnheader: 'table_cell',
  rowheader: 'table_cell',
  list: 'unordered_list',
  listitem: 'list_item',
  dialog: 'dialog_modal',
  SVGRoot: 'svg_root',
  math: 'math',
  group: 'group',
};

// 带 ref 的交互节点（ledger：ref 仅交互节点；iframe 也带）
const REF_TOKENS = new Set(['button', 'textbox', 'combobox', 'anchor', 'iframe', 'radio', 'checkbox', 'spinbutton', 'searchbox', 'listbox']);
// loc=css:<tag>[name=…] 的表单控件 token（tag 取真实 DOM tag，describeNode 补）
const CSS_LOC_TOKENS = new Set(['textbox', 'checkbox', 'radio', 'combobox', 'searchbox', 'spinbutton', 'listbox', 'output']);
// 无子节点但 name 非空时合成 text 子行（placeholder/label 兜底，对齐 round-02 textbox 行为）
const SYNTH_TEXT_TOKENS = new Set(['textbox', 'combobox', 'searchbox', 'spinbutton']);
// 需要 describeNode 补属性（tag/href/src/name）的角色
const ATTR_ROLES = new Set(['link', 'Iframe', ...CSS_LOC_TOKENS]);

const SUBTREE_ERROR = 'subtree scope requires root to be a snapshot ref such as @21 or a unique locator. Expected: await page.snapshot({ scope?, root?, includeActionMarks?, includeStableLocator? })';

function normalizeAxTree(rawNodes) {
  const nodes = (rawNodes || []).map(n => ({
    nodeId: Number(n.nodeId), // CDP NodeId 是字符串，统一转数字（与 childIds 同键）
    role: (n.role && n.role.value) || '',
    name: (n.name && n.name.value) || '',
    value: (n.value && n.value.value) || '',
    ignored: !!n.ignored,
    backendNodeId: n.backendDOMNodeId != null ? n.backendDOMNodeId : n.backendNodeId, // Electron 45 实际字段是 backendDOMNodeId
    attrs: null,
    // CDP 实际返回字符串 id（"2"），统一转数字；负数伪 id（文本边界）不在 nodes 里，查找自然 miss
    childIds: (n.childIds || []).map(Number),
    parent: n.parentId != null ? Number(n.parentId) : null,
  }));
  const byId = new Map(nodes.map(n => [n.nodeId, n]));
  for (const n of nodes) {
    for (const cid of n.childIds) {
      const cn = byId.get(cid);
      if (cn && cn.parent == null) cn.parent = n.nodeId;
    }
  }
  return nodes;
}

function buildLocator(token, node) {
  const attrs = node.attrs || {};
  if (token === 'anchor') return attrs.href ? `href:${attrs.href}` : null;
  if (token === 'button') return node.name ? `role:button[name="${node.name}"]` : null;
  if (CSS_LOC_TOKENS.has(token)) {
    const tag = (attrs.tag || 'input').toLowerCase();
    const name = attrs.name || node.name; // name 属性优先（round-02：loc name="q" 而可及名是 placeholder）
    return name ? `css:${tag}[name="${name}"]` : null;
  }
  return null;
}

function buildUrl(token, node) {
  const attrs = node.attrs || {};
  if (token === 'anchor') return attrs.href || null;
  if (token === 'iframe') return attrs.src || (attrs.srcdoc ? 'about:srcdoc' : null);
  return null;
}

function resolveSubtreeRoot(root, nodes, byId, prevRefs) {
  if (root.startsWith('@')) {
    const n = parseInt(root.slice(1), 10);
    const info = prevRefs && prevRefs.get(n);
    if (!info) return null;
    // 优先 backendNodeId（跨次 getFullAXTree 稳定）；nodeId 每次取树都会变，仅作同树兜底
    if (info.backendNodeId != null) {
      return nodes.find(nd => nd.backendNodeId === info.backendNodeId) || null;
    }
    return byId.get(info.nodeId) || null;
  }
  let m = /^role:([\w-]+)\[name="(.*)"\]$/.exec(root);
  if (m) return nodes.find(nd => !nd.ignored && ROLE_TOKEN_MAP[nd.role] === m[1] && nd.name === m[2]) || null;
  m = /^css:([\w-]+)\[name="(.*)"\]$/.exec(root);
  if (m) return nodes.find(nd => {
    const a = nd.attrs || {};
    return !nd.ignored && a.tag === m[1] && (a.name || nd.name) === m[2];
  }) || null;
  m = /^href:(.+)$/.exec(root);
  if (m) return nodes.find(nd => !nd.ignored && (nd.attrs || {}).href === m[1]) || null;
  return null;
}

function formatSnapshot(opts) {
  const {
    label = 'p1', title = '', nodes = [], refBase = 0,
    scope = 'full_page', root, includeStableLocator = true, prevRefs,
  } = opts || {};
  const byId = new Map(nodes.map(n => [n.nodeId, n]));
  const refs = new Map();
  let next = refBase;
  const lines = [`[${label} "${title}"]`];

  let startNode;
  if (scope === 'subtree') {
    startNode = root ? resolveSubtreeRoot(root, nodes, byId, prevRefs) : null;
    if (!startNode) throw new Error(SUBTREE_ERROR);
  } else {
    startNode = nodes.find(n => n.parent == null && ROLE_TOKEN_MAP[n.role] === 'root')
      || nodes.find(n => n.parent == null) || null;
  }
  if (!startNode) throw new Error('快照为空：未找到根节点');

  (function walk(node, depth) {
    // ignored 节点：不发产行但透明穿透递归（Chromium 用 ignored 包装节点挂可见内容；
    // display:none 整枝本就全 ignored，穿透后自然无输出）
    if (node.ignored) {
      for (const cid of node.childIds || []) {
        const cn = byId.get(cid);
        if (cn) walk(cn, depth);
      }
      return;
    }
    const token = ROLE_TOKEN_MAP[node.role];
    if (token === 'text') {
      lines.push(' '.repeat(depth * 2) + `text "${node.name}"`);
      return; // 文本叶不再下钻
    }
    let childDepth = depth;
    if (token) {
      const annos = [];
      if (REF_TOKENS.has(token)) {
        const ref = ++next; // refBase 语义 = 最后使用的 ref 号；新 ref 从 refBase+1 起
        refs.set(ref, { nodeId: node.nodeId, backendNodeId: node.backendNodeId, role: node.role, name: node.name, attrs: node.attrs });
        annos.push(`ref=${ref}`);
      }
      if (includeStableLocator) {
        const loc = buildLocator(token, node);
        if (loc) annos.push(`loc=${loc}`);
      }
      const url = buildUrl(token, node);
      if (url) annos.push(`url=${url}`);
      lines.push(' '.repeat(depth * 2) + token + (annos.length ? ` [${annos.join(', ')}]` : ''));
      childDepth = depth + 1;
    }
    // 未映射 token（generic 等）：不发产行、子层原地递归（透明容器）
    for (const cid of node.childIds || []) {
      const cn = byId.get(cid);
      if (cn) walk(cn, childDepth);
    }
    if (token && SYNTH_TEXT_TOKENS.has(token) && (node.childIds || []).length === 0 && node.name) {
      lines.push(' '.repeat(childDepth * 2) + `text "${node.name}"`);
    }
  })(startNode, 0);

  return { text: lines.join('\n'), refs, nextRefBase: next };
}

function createQlSnapshot({ getWebContents, cdp }) {
  const refBases = new Map();  // tabId → 下一页起始 ref（invalidate 不清）
  const refMaps = new Map();   // tabId → Map<ref, {nodeId, role, name, attrs}>
  const domEnabled = new Set();

  async function enrichAttrs(tabId, nodes) {
    for (const n of nodes) {
      if (n.ignored || !ATTR_ROLES.has(n.role) || n.backendNodeId == null) continue;
      try {
        const res = await cdp.send(tabId, 'DOM.describeNode', { backendNodeId: n.backendNodeId });
        const dom = (res && res.node) || {};
        const attrs = {};
        const pairs = dom.attributes || [];
        for (let i = 0; i + 1 < pairs.length; i += 2) attrs[pairs[i]] = pairs[i + 1];
        attrs.tag = String(dom.nodeName || '').toLowerCase();
        n.attrs = attrs;
      } catch { /* describeNode 失败不阻塞快照（loc/url 缺席） */ }
    }
  }

  async function snapshot(tabId, opts = {}) {
    const wc = getWebContents(tabId);
    if (!wc || (wc.isDestroyed && wc.isDestroyed())) throw new Error('view 不存在或已崩溃');
    cdp.attach(tabId);
    if (!domEnabled.has(tabId)) {
      try { await cdp.send(tabId, 'DOM.enable'); domEnabled.add(tabId); } catch { /* 部分环境免 enable */ }
    }
    const raw = await cdp.send(tabId, 'Accessibility.getFullAXTree');
    const nodes = normalizeAxTree(raw.nodes);
    await enrichAttrs(tabId, nodes);
    const result = formatSnapshot({
      label: opts.label || 'p1',
      title: wc.getTitle() || '',
      nodes,
      refBase: refBases.get(tabId) || 0,
      scope: opts.scope || 'full_page',
      root: opts.root,
      includeStableLocator: opts.includeStableLocator !== false,
      prevRefs: refMaps.get(tabId),
    });
    refBases.set(tabId, result.nextRefBase);
    refMaps.set(tabId, result.refs);
    return { text: result.text, refs: result.refs };
  }

  // 导航后 ref 失效：清映射但保留 refBase（新快照 ref 续接递增，不复用旧号）
  function invalidate(tabId) { refMaps.delete(tabId); }
  function refMap(tabId) { return refMaps.get(tabId) || null; }
  function refBase(tabId) { return refBases.get(tabId) || 0; }

  return { snapshot, invalidate, refMap, refBase };
}

module.exports = { formatSnapshot, normalizeAxTree, createQlSnapshot, ROLE_TOKEN_MAP, SUBTREE_ERROR };