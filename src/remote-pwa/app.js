'use strict';
// cli-desk 远程 PWA 逻辑：token 配对、四视图、WS 客户端（回放/重连）、xterm 终端。
// 红线提醒（main.js:333-338 在案教训）：\r 由服务端两步写入负责，前端只发文本、绝不发回车。
(() => {
  const TOKEN_KEY = 'cliDeskRemoteToken';
  const app = document.getElementById('app');

  // ---------- 小工具 ----------
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const k in (attrs || {})) {
      if (k === 'class') n.className = attrs[k];
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), attrs[k]);
      else n.setAttribute(k, attrs[k]);
    }
    for (const kid of kids) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  }
  function relTime(ts) {
    if (!ts) return '';
    const s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return Math.floor(s) + '秒前';
    if (s < 3600) return Math.floor(s / 60) + '分钟前';
    if (s < 86400) return Math.floor(s / 3600) + '小时前';
    return Math.floor(s / 86400) + '天前';
  }
  function cwdBase(cwd) {
    const parts = String(cwd || '').split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || String(cwd || '');
  }
  function toast(msg) {
    const t = el('div', { class: 'toast' }, msg);
    document.body.append(t);
    setTimeout(() => t.remove(), 3000);
  }

  // ---------- token ----------
  // 扫码进入：URL 带 #k=<token> → 存 localStorage 并清 hash（不让 token 留在地址栏/历史）
  function takeHashToken() {
    const m = /[#&]k=([^&]+)/.exec(location.hash || '');
    if (!m) return;
    localStorage.setItem(TOKEN_KEY, decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname + location.search);
  }
  const getToken = () => localStorage.getItem(TOKEN_KEY) || '';

  // ---------- REST ----------
  async function api(path, init) {
    const res = await fetch(path, Object.assign({}, init, {
      headers: Object.assign({ Authorization: 'Bearer ' + getToken() }, (init && init.headers) || {}),
    }));
    if (res.status === 401) {
      showUnpaired('配对已失效，请回电脑端 cli-desk 设置里重新扫码配对');
      throw Object.assign(new Error('unauthorized'), { unauthorized: true });
    }
    return res;
  }

  // ---------- 详情视图状态（WS/终端/定时器都在这套里，切视图必须整体拆） ----------
  let ws = null, wsIntent = false, term = null, fitAddon = null;
  let rzHandler = null, rzTimer = null, decoder = null, trTimer = null;

  function teardownDetail() {
    wsIntent = false;
    if (ws) { const w = ws; ws = null; w.onopen = w.onmessage = w.onclose = w.onerror = null; try { w.close(); } catch (e) { } }
    if (rzTimer) { clearTimeout(rzTimer); rzTimer = null; }
    if (trTimer) { clearInterval(trTimer); trTimer = null; }
    if (rzHandler) { window.removeEventListener('resize', rzHandler); rzHandler = null; }
    if (term) { const t = term; term = null; try { t.dispose(); } catch (e) { } }
    fitAddon = null;
    decoder = null;
  }

  // ---------- 视图④：未配对 / 配对失效 ----------
  function showUnpaired(msg) {
    teardownDetail();
    app.innerHTML = '';
    app.append(el('div', { class: 'unpaired' },
      el('div', { class: 'unpaired-title' }, '未配对'),
      el('div', { class: 'unpaired-msg' }, msg || '请在电脑端 cli-desk 设置的「手机远程」里扫码配对'),
      el('button', { class: 'btn primary', onclick: () => location.reload() }, '重试')));
  }

  // ---------- 视图①：会话列表 ----------
  function showList() {
    teardownDetail();
    app.innerHTML = '';
    const listHost = el('div', { class: 'list' });
    app.append(
      el('div', { class: 'topbar' },
        el('span', { class: 'topbar-title' }, '会话'),
        el('button', { class: 'btn', onclick: () => showList() }, '刷新')),
      listHost,
      el('button', { class: 'fab', onclick: () => showNew() }, '＋'));
    renderList(listHost);
  }
  async function renderList(host) {
    try {
      const res = await api('/api/sessions');
      const body = await res.json();
      const sessions = body.sessions || [];
      host.innerHTML = '';
      if (!sessions.length) {
        host.append(el('div', { class: 'empty' }, '暂无会话，点右下角 ＋ 新建'));
        return;
      }
      for (const s of sessions) {
        // 验收#4：列表=桌面侧边栏全量会话。live 带 termId 直连；历史会话（termId=null）点按→resume 拉起
        const live = !!s.termId;
        const active = live && Date.now() - (s.lastOut || 0) < 5000;
        const card = el('div', { class: 'card' + (live ? '' : ' dead') },
          el('div', { class: 'card-row' },
            el('span', { class: 'dot ' + (active ? 'on' : 'off') }),
            el('span', { class: 'term' }, live ? s.termId : (s.title || '历史会话')),
            el('span', { class: 'base' }, cwdBase(s.cwd)),
            el('span', { class: 'time' }, relTime(s.lastOut))),
          el('div', { class: 'cwd-path' }, s.cwd || ''),
          el('div', { class: 'snippet' }, s.snippet || ''));
        card.addEventListener('click', () => { if (live) showDetail(s.termId, s.cwd); else resumeSession(s, card); });
        host.append(card);
      }
    } catch (e) {
      if (!e.unauthorized) host.append(el('div', { class: 'empty' }, '加载失败：' + e.message));
    }
  }

  // 点按历史会话（验收#4）：POST /api/resume → 主程序 --resume 拉起（已在跑则直连）→ 进详情
  async function resumeSession(s, card) {
    if (!s.sessionId) { toast('无法恢复：缺少会话 ID'); return; }
    card.style.pointerEvents = 'none';
    const snip = card.querySelector('.snippet');
    const oldText = snip ? snip.textContent : '';
    if (snip) snip.textContent = '正在恢复会话…';
    try {
      const res = await api('/api/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: s.sessionId }),
      });
      const r = await res.json();
      if (!res.ok) throw new Error(r.error || ('HTTP ' + res.status));
      showDetail(r.termId, s.cwd);
    } catch (e) {
      if (!e.unauthorized) {
        if (snip) snip.textContent = oldText;
        card.style.pointerEvents = '';
        toast('恢复失败：' + e.message);
      }
    }
  }

  // ---------- 视图③：新建会话 ----------
  function showNew() {
    teardownDetail();
    app.innerHTML = '';
    const host = el('div', { class: 'newview' });
    const projHost = el('div', { class: 'projs' });
    const ta = el('textarea', { class: 'prompt', rows: '4', placeholder: '想让它做什么？（可留空）' });
    const errEl = el('div', { class: 'err' });
    const goBtn = el('button', { class: 'btn primary wide', onclick: create }, '创建并发送');
    host.append(
      el('div', { class: 'section-title' }, '工作目录'),
      projHost,
      el('div', { class: 'section-title' }, '任务提示'),
      ta, errEl, goBtn);
    app.append(
      el('div', { class: 'topbar' },
        el('button', { class: 'btn', onclick: () => showList() }, '‹ 返回'),
        el('span', { class: 'topbar-title' }, '新建会话')),
      host);
    let selCwd = null;
    (async () => {
      try {
        const res = await api('/api/projects');
        const body = await res.json();
        const projects = body.projects || [];
        if (!projects.length) projHost.append(el('div', { class: 'empty' }, '没有项目（先在电脑端配置项目目录）'));
        for (const p of projects) {
          const row = el('div', { class: 'proj' },
            el('div', { class: 'base' }, cwdBase(p.cwd)),
            el('div', { class: 'cwd-path' }, p.cwd || ''));
          row.addEventListener('click', () => {
            selCwd = p.cwd;
            for (const r of projHost.children) r.classList.remove('sel');
            row.classList.add('sel');
          });
          projHost.append(row);
        }
      } catch (e) {
        if (!e.unauthorized) errEl.textContent = '项目加载失败：' + e.message;
      }
    })();
    async function create() {
      if (!selCwd) { errEl.textContent = '请先选择工作目录'; return; }
      goBtn.disabled = true;
      try {
        const res = await api('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: selCwd, prompt: ta.value || undefined }),
        });
        const r = await res.json();
        if (!res.ok) throw new Error(r.error || ('HTTP ' + res.status));
        showDetail(r.termId, selCwd);
      } catch (e) {
        errEl.textContent = '创建失败：' + e.message;
        goBtn.disabled = false;
      }
    }
  }

  // ---------- 视图②：会话详情（xterm + WS） ----------
  function showDetail(termId, cwd) {
    teardownDetail();
    app.innerHTML = '';
    const badge = el('span', { class: 'badge' }, '连接中');
    const setBadge = (text, cls) => { badge.textContent = text; badge.className = 'badge' + (cls ? ' ' + cls : ''); };
    const host = el('div', { class: 'term-host' });
    const input = el('input', { class: 'chat-input', type: 'text', placeholder: '输入内容…', autocomplete: 'off' });
    const sendBtn = el('button', { class: 'btn primary', onclick: send }, '发送');
    // 终端/记录切换（独立滚动需求）：「记录」= 会话 jsonl 转录、原生滚动纯本地；
    // 「终端」保持实时镜像（共享 TUI 视图，不滚动）。输入条两页都可见，回复照旧走终端。
    const trHost = el('div', { class: 'tr-host' });
    trHost.style.display = 'none';
    const segTerm = el('button', { class: 'seg-btn on', onclick: () => setTab('term') }, '终端');
    const segTr = el('button', { class: 'seg-btn', onclick: () => setTab('tr') }, '记录');
    app.append(
      el('div', { class: 'topbar' },
        el('button', { class: 'btn', onclick: () => showList() }, '‹ 列表'),
        el('span', { class: 'term' }, termId),
        badge),
      el('div', { class: 'detail-cwd' }, cwd || ''),
      el('div', { class: 'seg' }, segTerm, segTr),
      host,
      trHost,
      el('div', { class: 'inputbar' }, input, sendBtn));

    // xterm：规格钉死 fontSize 13 / 背景 #0c1017 / convertEol:false
    term = new Terminal({
      fontSize: 13,
      convertEol: false,
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace',
      theme: { background: '#0c1017', foreground: '#d8dee9', cursor: '#79c0ff', selectionBackground: '#264f7866' },
    });
    fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    try { fitAddon.fit(); } catch (e) { }

    // 会话尺寸适配（验收#5）：一个 PTY 只有一个尺寸，Claude 按会话真实列数排版；
    // 手机把字号缩到整宽放得下（等宽字宽≈0.62×字号，下限 4px），仍超宽时 .term-host 横向滚动兜底。
    // 服务端 size 帧先于回放到达：先摆好终端再收流，不错位。
    let sessCols = 0, sessRows = 0;
    function applySize(cols, rows) {
      if (!term || !(cols > 0) || !(rows > 0)) return;
      const w = Math.max(60, host.clientWidth - 8);
      const fs = Math.max(4, Math.min(16, Math.floor(w / (cols * 0.62))));
      try { term.options.fontSize = fs; } catch (e) { }
      try { term.resize(cols, rows); } catch (e) { }
      sessCols = cols; sessRows = rows;
    }

    // 独立滚动需求（验收⑥重做）：手机竖划不再发送任何终端事件——旧方案合成滚轮序列滚的是
    // 共享 TUI 视图，手机与桌面会一起动（用户否决）。历史阅读由「记录」视图承担（原生滚动）；
    // 这里只保留超宽会话的横向平移兜底（验收#5）。preventDefault 拦 iOS 页面回弹与合成鼠标事件。
    let tX = null;
    host.addEventListener('touchstart', e => {
      if (e.touches.length === 1) tX = e.touches[0].clientX;
    }, { passive: true });
    host.addEventListener('touchmove', e => {
      if (tX == null || e.touches.length !== 1) return;
      const x = e.touches[0].clientX;
      if (host.scrollWidth > host.clientWidth) host.scrollLeft += tX - x; // 超宽会话横向平移兜底（验收#5）
      tX = x;
      e.preventDefault();
    }, { passive: false });
    const endTouch = () => { tX = null; };
    host.addEventListener('touchend', endTouch);
    host.addEventListener('touchcancel', endTouch);
    rzHandler = () => {
      if (rzTimer) clearTimeout(rzTimer);
      rzTimer = setTimeout(() => {
        rzTimer = null;
        if (!term) return;
        if (sessCols) applySize(sessCols, sessRows); // 会话尺寸已知：只按新宽度重算字号
        else if (fitAddon) { try { fitAddon.fit(); } catch (e) { } }
      }, 200);
    };
    window.addEventListener('resize', rzHandler);

    // ---------- 记录视图：会话转录（GET /api/transcript），原生滚动纯本地、零发终端 ----------
    let trLastJson = null, trOk = false;
    function setTab(tab) {
      segTerm.className = 'seg-btn' + (tab === 'term' ? ' on' : '');
      segTr.className = 'seg-btn' + (tab === 'tr' ? ' on' : '');
      host.style.display = tab === 'term' ? '' : 'none';
      trHost.style.display = tab === 'tr' ? '' : 'none';
      if (tab === 'term' && term) { try { term.refresh(0, term.rows - 1); } catch (e) { } } // display:none→块 后重绘
      if (tab === 'tr') {
        loadTranscript();
        if (!trTimer) trTimer = setInterval(loadTranscript, 5000); // 服务端 mtime 缓存，无变化时零成本
      } else if (trTimer) { clearInterval(trTimer); trTimer = null; }
    }
    async function loadTranscript() {
      let entries;
      try {
        const res = await api('/api/transcript?termId=' + encodeURIComponent(termId));
        if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
        entries = (await res.json()).entries || [];
      } catch (e) {
        if (e.unauthorized) return; // api() 已跳未配对视图
        if (!trOk) { trHost.innerHTML = ''; trHost.append(el('div', { class: 'empty' }, e.status === 404 ? '该会话暂无记录' : '记录加载失败')); }
        return; // 已成功加载过 → 瞬时错误不打断阅读，等下轮轮询
      }
      const json = JSON.stringify(entries);
      if (json === trLastJson) return; // 无变化 → 不动 DOM，不打扰阅读
      trLastJson = json; trOk = true;
      const atBottom = trHost.scrollHeight - trHost.scrollTop - trHost.clientHeight < 60; // 翻历史中不拽回
      trHost.innerHTML = '';
      if (!entries.length) { trHost.append(el('div', { class: 'empty' }, '暂无记录')); return; }
      for (const en of entries) {
        trHost.append(el('div', { class: 'tr-msg tr-' + en.role },
          el('div', { class: 'tr-role' }, en.role === 'user' ? '我' : en.role === 'assistant' ? 'Claude' : '工具'),
          el('div', { class: 'tr-text' }, en.text)));
      }
      if (atBottom) trHost.scrollTop = trHost.scrollHeight; // 在底部时跟随新内容
    }

    function send() {
      const msg = input.value;
      if (!msg) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) { toast('未连接，稍后再试'); return; }
      ws.send(JSON.stringify({ t: 'input', data: msg })); // \r 由服务端两步写入负责，前端不发回车
      input.value = '';
    }
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); send(); } });

    // WS 客户端：退避 1s/2s/4s/8s 封顶；每次 open 先 clear（回放会重发全量历史，防重复）
    let backoff = 1000;
    let opened = false; // 本次尝试是否成功打开过
    let refused = 0;    // 连续"从未打开"的次数（升级即拒：会话多半已不在，评审 Important #4 场景 b）
    wsIntent = true;
    function tryOpen() {
      if (!wsIntent) return;
      opened = false;
      const w = new WebSocket(`ws://${location.host}/ws?termId=${encodeURIComponent(termId)}&k=${encodeURIComponent(getToken())}`);
      // 浏览器默认 binaryType='blob'：e.data 是 Blob，TextDecoder.decode(Blob) 读不出来，
      // 二进制帧（回放+实时）会全部丢失、终端永远空白（Task 9 验收实锤）。必须显式 arraybuffer。
      w.binaryType = 'arraybuffer';
      ws = w;
      w.onopen = () => {
        opened = true; refused = 0;
        decoder = new TextDecoder();
        if (term) try { term.clear(); } catch (e) { } // 浏览器保证 open 先于 message，此处 clear 安全
      };
      w.onmessage = e => {
        if (typeof e.data !== 'string') { // 二进制 → 终端字节流
          if (term && decoder) term.write(decoder.decode(e.data, { stream: true }));
          return;
        }
        let m; try { m = JSON.parse(e.data); } catch (err) { return; }
        if (m.t === 'size') { applySize(m.cols, m.rows); } // 会话真实尺寸 → 缩放字号完整显示（验收#5）
        else if (m.t === 'ready') { backoff = 1000; setBadge('已连接', 'ok'); }
        else if (m.t === 'exit') {
          wsIntent = false; // 终态：会话结束后服务端随即 close(1000)，不再重连（评审 Important #4 场景 a）
          setBadge('已结束', 'end');
          input.disabled = true; sendBtn.disabled = true;
          input.placeholder = '会话已结束';
        } else if (m.t === 'kicked') {
          toast('token 已重新生成，请重新配对');
          showList(); // token 已失效的话，列表加载 401 会自动落到未配对视图
        }
      };
      const onDown = () => {
        if (!wsIntent) return;
        if (ws === w) ws = null;
        if (!opened) {
          refused++;
          if (refused >= 3) { // 连续 3 次都连都没连上：会话多半已不存在，别永久轮询死会话
            setBadge('连不上，会话可能已结束', 'end');
            input.disabled = true; sendBtn.disabled = true;
            input.placeholder = '会话不可用';
            return;
          }
        }
        setBadge('重连中…', 'warn');
        const wait = backoff;
        backoff = Math.min(backoff * 2, 8000);
        setTimeout(() => { if (wsIntent && !ws) tryOpen(); }, wait);
      };
      w.onclose = onDown;
      w.onerror = () => { try { w.close(); } catch (e) { } }; // close 随后必到，重连统一走 onclose
    }
    tryOpen();
  }

  // ---------- 启动 ----------
  takeHashToken();
  if (!window.Terminal || !window.FitAddon) {
    app.append(el('div', { class: 'unpaired' },
      el('div', { class: 'unpaired-title' }, '资源加载失败'),
      el('div', { class: 'unpaired-msg' }, '终端组件没有加载出来，请刷新重试')));
  } else if (!getToken()) {
    showUnpaired();
  } else {
    showList();
  }
})();