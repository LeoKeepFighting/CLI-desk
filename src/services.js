'use strict';
// 后台服务(Strata / Hindsight)的生命周期管理:探测、启动、停止、启动序列、门禁。
// 纯 CommonJS,不 require electron;依赖注入 spawn/fetch/sleep/netstat,便于 node --test。
const fs = require('fs');
const path = require('path');
const { spawn: cpSpawn } = require('child_process');

// Control 启动路径解析:`strata update` 把新 Control 装进 components/control/(active.json 记活跃版本);
// terminal/current 是桌面安装的 junction,装在装的那一刻就冻结旧版。裸起 current 的 server.py 会把
// Control 永远钉在旧版(引擎能切是因为 server 启动时自己挑引擎,Control 代码不会)。
// 优先活跃包(自带 python+serve+bin),缺了回退 terminal/current(旧布局)。
const STRATA_TERMINAL = 'C:\\Users\\LeoD\\AppData\\Local\\Strata\\terminal';
const STRATA_CONTROL_DIR = 'E:\\Strata\\components\\control';
function activeControlRoot() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(STRATA_CONTROL_DIR, 'active.json'), 'utf8'));
    const root = path.join(STRATA_CONTROL_DIR, String(j.folder || j.version || ''));
    if (fs.existsSync(path.join(root, 'serve', 'server.py'))) return root;
  } catch { }
  return path.join(STRATA_TERMINAL, 'current');
}
const STRATA_CFG = 'E:\\Strata\\install\\strata-qwen4-35b-a3b-ud-q4_k_xl.json';
const HINDSIGHT_DIR = 'E:\\Workstation\\01-apps\\hindsight';
const CLASH = { name: 'Clash', port: 7897 };
const CLASH_EXE = 'D:\\Software\\Clash Verge\\clash-verge.exe';
const CLASH_IMAGES = ['clash-verge.exe', 'verge-mihomo.exe'];
const PROXY_URL = 'http://127.0.0.1:7897';
const START_TIMEOUT_MS = 300000; // 模型加载可能一两分钟,留 5 分钟
const POLL_INTERVAL_MS = 3000;

const SERVICES = {
  strata: {
    name: 'Strata', port: 8080, healthUrl: 'http://127.0.0.1:8080/health',
    // 端口通但模型没加载完不算就绪(Review Focus 1)
    ready: h => !!h && h.status === 'ok' && h.loaded === true,
  },
  hindsight: {
    name: 'Hindsight', port: 8888, healthUrl: 'http://127.0.0.1:8888/health',
    ready: h => !!h && h.status === 'healthy',
  },
};

// netstat -ano 文本里取某端口 LISTENING 行的 PID;TIME_WAIT 等不算
function parsePidFromNetstat(text, port) {
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== 'TCP' || cols.length < 5) continue;
    if (cols[3] !== 'LISTENING') continue;
    if (cols[1] === `127.0.0.1:${port}`) return Number(cols[cols.length - 1]);
  }
  return null;
}

const hasRefused = e => !!e && (
  e.code === 'ECONNREFUSED' ||
  (e.cause && (e.cause.code === 'ECONNREFUSED' ||
    (Array.isArray(e.cause.errors) && e.cause.errors.some(x => x && x.code === 'ECONNREFUSED'))))
);

// 2xx+JSON → up(带 data);ECONNREFUSED → down;超时/非 2xx/解析错 → unknown(fail-open 依据)
async function probeHealth(url, { fetchImpl, timeoutMs = 2500 } = {}) {
  const f = fetchImpl || globalThis.fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await f(url, { signal: ac.signal });
    if (!res || !res.ok) return { state: 'unknown' };
    return { state: 'up', data: await res.json() };
  } catch (err) {
    if (hasRefused(err)) return { state: 'down' };
    return { state: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}

// TCP 端口探测(Clash 没有 HTTP 健康接口,看 connect 通不通):
// connect 成功 = up;ECONNREFUSED = down;超时/其他 = unknown
async function probePort(port, { connect, timeoutMs = 2500 } = {}) {
  const doConnect = connect || ((p, ms) => new Promise(resolve => {
    const net = require('net');
    const s = net.connect({ host: '127.0.0.1', port: p });
    const t = setTimeout(() => { s.destroy(); resolve('timeout'); }, ms);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve('ok'); });
    s.on('error', err => { clearTimeout(t); resolve(err && err.code === 'ECONNREFUSED' ? 'refused' : 'other'); });
  }));
  const r = await doConnect(port, timeoutMs);
  if (r === 'ok') return { state: 'up' };
  if (r === 'refused') return { state: 'down' };
  return { state: 'unknown' };
}

// 代理在跑时注入新会话的环境变量;本地地址(Strata/Hindsight 等)走 NO_PROXY 直连
function proxyEnvFor(active) {
  if (!active) return {};
  const no = 'localhost,127.0.0.1,::1';
  return { HTTP_PROXY: PROXY_URL, HTTPS_PROXY: PROXY_URL, ALL_PROXY: PROXY_URL, NO_PROXY: no, no_proxy: no };
}

// 停止守卫的智能判定:只有"真有任务在跑"才阻止停服务。
// Strata 侧:/metrics 的 live.state 生成中为 "generating"(实测),空闲 "idle";排队也算忙。
function isStrataBusy(metrics) {
  const l = metrics && metrics.live;
  if (!l) return false;
  return (typeof l.state === 'string' && l.state !== 'idle') || Number(l.queued) > 0;
}
// 终端侧:最近 windowMs 内有输出视为有任务在动(空闲会话等输入时没有输出)。
// 启发式的盲区:任务在跑长静默命令(如编译)时可能放行——这是用户选定的权衡。
function termActive(lastOut, now = Date.now(), windowMs = 30000) {
  return lastOut > 0 && now - lastOut < windowMs;
}

// 读文件末尾若干行(日志尾用);文件不存在或读失败返回 ''
function readTail(file, maxBytes = 200000, maxLines = 30) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (start > 0) lines.shift(); // 首行可能被截断
    return lines.slice(-maxLines).join('\n');
  } catch { return ''; }
}

function defaultSpawn(file, args, opts) {
  return cpSpawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, ...opts });
}
function defaultKillTree(pid) {
  return new Promise(resolve => {
    try {
      const p = cpSpawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      p.on('exit', resolve); p.on('error', resolve);
    } catch { resolve(); }
  });
}
function defaultKillImages(images) {
  for (const name of images) {
    try { cpSpawn('taskkill.exe', ['/IM', name, '/F'], { windowsHide: true }).on('error', () => { }); } catch { }
  }
  return Promise.resolve();
}
function defaultNetstat() {
  return new Promise(resolve => {
    try {
      let out = '';
      const p = cpSpawn('netstat.exe', ['-ano'], { windowsHide: true });
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', d => { out += d; });
      p.on('exit', () => resolve(out)); p.on('error', () => resolve(''));
    } catch { resolve(''); }
  });
}

// 解析 env.bat 里的 `set KEY=VALUE` 行(去成对引号;@echo off/rem/空行自然不匹配)
function parseEnvBat(file) {
  const out = {};
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*set\s+([^=]+?)\s*=(.*)$/i);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
    out[m[1].trim()] = v;
  }
  return out;
}

// ---------- 模型 run config 扫描/选择(服务面板模型浮窗) ----------
// E:\Strata\install 下每份 strata-<id>.json 是一个模型的 run config(strata setup 写入,
// `strata launch` 装新模型时生成)。坏 JSON/非 strata-*.json 文件跳过不抛。
function scanModelConfigs(installDir) {
  let names = [];
  try { names = fs.readdirSync(installDir); } catch { return []; }
  const out = [];
  for (const name of names.slice().sort()) {
    const m = /^strata-(.+)\.json$/.exec(name);
    if (!m) continue;
    let j = null;
    try { j = JSON.parse(fs.readFileSync(path.join(installDir, name), 'utf8')); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const args = Array.isArray(j.args) ? j.args : [];
    let ctx = '';
    const i = args.indexOf('--max-context');
    if (i >= 0 && Number(args[i + 1]) > 0) ctx = Math.round(Number(args[i + 1]) / 1024) + 'k';
    // 显示名优先 display_name(strata 收编自定义模型时写的人类可读名,如 "Qwen4 Uncensored v6 Q4_K_M"),否则 model_name/文件名干
    out.push({ id: m[1], path: path.join(installDir, name), name: String(j.display_name || j.model_name || m[1]), ctx });
  }
  return out;
}

// 排序:order 里存在且未重复的 id 按 order 顺序在前;order 未覆盖的新发现按扫描序追加在尾。
function orderedModels(configs, order) {
  const byId = new Map(configs.map(c => [c.id, c]));
  const used = new Set();
  const out = [];
  for (const id of (order || [])) {
    if (byId.has(id) && !used.has(id)) { out.push(byId.get(id)); used.add(id); }
  }
  for (const c of configs) if (!used.has(c.id)) out.push(c);
  return out;
}

// spawn 参数里是否 hindsight 入口(main.js 记录拉起时间用;审查 C1:String(args).join 不存在)
function isHindsightSpawn(args) { return String(args).includes('hindsight'); }

// 生效模型(B 语义):selected 有效 → 它;否则排序后第一名;都不行 → fallbackPath(id 为 null)。
function resolveActiveModel(configs, order, selected, fallbackPath) {
  const hit = configs.find(c => c.id === selected);
  if (hit) return { id: hit.id, path: hit.path };
  const first = orderedModels(configs, order)[0];
  if (first) return { id: first.id, path: first.path };
  return { id: null, path: fallbackPath };
}

// 启动参数(对象形态):{ file, args, opts }
// hindsight 用 pythonw.exe(GUI 子系统,永不创建控制台)直接跑模块入口,
// 绕开 cmd.exe 在 electron 环境下被 Windows Terminal 接管弹出窗口的问题;
// env.bat 变量 spawn 时解析注入,日志用打开的 fd 接住(等价于原来的 >> server.log 2>&1)。
// strata 的 configPath 可选:服务面板按"生效模型"传入,缺省维持 STRATA_CFG。
function launchArgs(which, configPath) {
  if (which === 'strata') {
    const root = activeControlRoot();
    return {
      file: path.join(root, 'python', 'python.exe'),
      args: [path.join(root, 'serve', 'server.py'), '--engine', 'strata', '--config', configPath || STRATA_CFG, '--port', String(SERVICES.strata.port)],
      opts: undefined,
    };
  }
  if (which === 'hindsight') {
    let logFd = 'ignore';
    try { logFd = fs.openSync(path.join(HINDSIGHT_DIR, 'logs', 'server.log'), 'a'); } catch { }
    return {
      file: path.join(HINDSIGHT_DIR, '.venv', 'Scripts', 'pythonw.exe'),
      args: ['-c', 'from hindsight_api.main import main; main()'],
      opts: {
        cwd: HINDSIGHT_DIR,
        env: { ...process.env, ...parseEnvBat(path.join(HINDSIGHT_DIR, 'env.bat')) },
        stdio: ['ignore', logFd, logFd],
      },
    };
  }
  // --lightweight: fork 新增参数,冷启动直达轻量模式(不建主窗口)。
  // 只有冷启动会走到这里(ensureUp 探测确定 down 才 spawn);
  // verge 已在跑时副实例的 argv 会被转发给主实例并触发"显示窗口",绝不能带这个参数。
  return { file: CLASH_EXE, args: ['--lightweight'], opts: undefined };
}

const WHICH = ['strata', 'hindsight', 'clash'];

function createManager({ spawn, killTree, killImages, fetchImpl, sleep, netstat, probePortImpl, configFor, onEvent, log } = {}) {
  const doSpawn = spawn || defaultSpawn;
  const doKill = killTree || defaultKillTree;
  const doKillImages = killImages || defaultKillImages;
  const doNetstat = netstat || defaultNetstat;
  const doSleep = sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const doLog = log || (() => { });
  const state = {};
  for (const which of WHICH) state[which] = { state: 'unknown', pid: null, health: null, since: 0 };

  async function probe(which) {
    const st = state[which];
    if (which === 'clash') { // 代理客户端:TCP 探测,不参与门禁/序列
      const r = probePortImpl ? await probePortImpl(CLASH.port) : await probePort(CLASH.port);
      st.state = r.state;
      return st;
    }
    const r = await probeHealth(SERVICES[which].healthUrl, { fetchImpl });
    if (r.state === 'up') {
      st.state = SERVICES[which].ready(r.data) ? 'up' : 'starting';
      st.health = r.data;
      st.since = Date.now();
    } else if (r.state === 'down') {
      st.state = 'down'; st.health = null;
    } else {
      st.state = 'unknown'; st.health = null;
    }
    return st;
  }

  function snapshot() {
    let gateReady = true, gateReason = '';
    for (const which of Object.keys(SERVICES)) {
      const st = state[which];
      if (st.state === 'up' || st.state === 'unknown') continue; // unknown fail-open
      gateReady = false;
      if (!gateReason) {
        gateReason = st.state === 'starting' ? `${SERVICES[which].name} 启动中`
          : st.state === 'error' ? `${SERVICES[which].name} 启动失败`
            : `${SERVICES[which].name} 未启动`;
      }
    }
    // 审查 I1:ensureUp 在飞(inflight)期间,3s refresh 的独立探针可能把状态写回 down——
    // 上报时映射回 starting,止住 UI 红黄震荡;门禁语义不变(starting/down 都拦)
    const reported = which => (inflight[which] && state[which].state === 'down'
      ? { ...state[which], state: 'starting' }
      : { ...state[which] });
    return {
      strata: reported('strata'),
      hindsight: reported('hindsight'),
      clash: { ...state.clash },
      gateReady,
      gateReason,
    };
  }

  // M1:比较键=渲染层/托盘实际消费的字段(各 state+门禁)。pid/since/health 不入键——
  // since 每次探针成功都刷新、health 含连接池遥测抖动,入键则稳态永不"不变",
  // 门控形同虚设;将来新消费者要读别的字段,必须同步加进键,否则变化被静默吞掉。
  let lastEmittedKey = null;
  function emit(s) {
    const k = JSON.stringify([s.strata.state, s.hindsight.state, s.clash.state, s.gateReady, s.gateReason]);
    if (!onEvent || k === lastEmittedKey) return;
    lastEmittedKey = k;
    onEvent(s);
  }

  // 确保某服务在跑:确定 down 才 spawn(unknown 可能是收养/探针超时,fail-open 先等),
  // 轮询到 up;超时 → error。启动期间状态保持 starting,启动中的重复调用复用同一个 promise。
  const inflight = {};
  async function ensureUp(which) {
    if (inflight[which]) return inflight[which];
    const run = (async () => {
      let spawned = false;
      const trySpawn = () => {
        if (spawned) return;
        spawned = true;
        state[which].state = 'starting';
        emit(snapshot());
        try {
          // configFor(which) 给 strata 传"生效模型"的 run config 路径;不传/返回空维持 STRATA_CFG
          const { file, args, opts } = launchArgs(which, configFor ? configFor(which) : undefined);
          doLog(`spawn ${which}: ${file} ${args.join(' ')}`);
          const p = doSpawn(file, args, opts);
          state[which].pid = (p && p.pid) || null;
          if (p && p.unref) p.unref();
        } catch (e) {
          doLog(`spawn ${which} threw: ${(e && e.message) || e}`);
          state[which].state = 'error';
        }
      };
      let st = await probe(which);
      if (st.state === 'up') { doLog(`${which}: already up (adopt)`); return st; }
      if (st.state === 'down') trySpawn();
      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (state[which].state === 'error') return state[which];
        st = await probe(which);
        if (st.state === 'up') { doLog(`${which}: up`); return st; }
        if (st.state === 'down') trySpawn();
        // 启动期间探针 down/unknown 不把状态打回 down,避免红点误判诱导重复点击
        if (spawned && state[which].state !== 'error') state[which].state = 'starting';
        await doSleep(POLL_INTERVAL_MS);
      }
      doLog(`${which}: ensureUp timeout (5min) → error`);
      state[which].state = 'error';
      return state[which];
    })();
    inflight[which] = run;
    try { return await run; } finally { delete inflight[which]; }
  }

  async function refresh() {
    await Promise.all(WHICH.map(probe));
    const s = snapshot();
    emit(s);
    return s;
  }

  async function sequence() {
    doLog('sequence: manual start begin');
    const s1 = await ensureUp('strata');   // Hindsight 拿 Strata 当提取模型,必须先起
    doLog(`sequence: strata → ${s1.state}`);
    const s2 = await ensureUp('hindsight');
    doLog(`sequence: hindsight → ${s2.state}`);
    doLog('sequence: manual start done');
    return refresh();
  }

  async function start(which) {
    await ensureUp(which);
    return refresh();
  }

  async function stop(which) {
    if (which === 'clash') { // 按镜像名杀 GUI+内核,不走端口 PID
      await doKillImages(CLASH_IMAGES);
      state.clash.state = 'down';
      return true;
    }
    const pid = parsePidFromNetstat(await doNetstat(), SERVICES[which].port);
    doLog(`stop ${which}${pid ? `: kill pid ${pid}` : ': no listening pid found'}`);
    if (pid) { await doKill(pid); state[which].pid = null; }
    state[which].state = 'down';
    if (which === 'strata') { // 级联停 Hindsight
      const pid2 = parsePidFromNetstat(await doNetstat(), SERVICES.hindsight.port);
      doLog(`stop hindsight (cascade)${pid2 ? `: kill pid ${pid2}` : ': no listening pid found'}`);
      if (pid2) { await doKill(pid2); state.hindsight.pid = null; }
      state.hindsight.state = 'down';
    }
    return true;
  }

  return { refresh, snapshot, sequence, start, stop };
}

// 关闭流程判定:Strata 没确定停止才弹窗(含启动中/探针异常);Strata 已停时才清理 Hindsight 孤儿
const strataActive = snap => snap.strata.state !== 'down';
const hindsightOrphan = snap => snap.strata.state === 'down' && snap.hindsight.state !== 'down';

// ---------- Strata 更新(手动检查/执行,面板按钮触发) ----------
// CLI 入口跟随活跃包:检查/更新跑新版代码
function strataCli() {
  return path.join(activeControlRoot(), 'bin', 'strata.cmd');
}
// running 版本:端口上 server 进程 cmdline 里的真实代码树(→ 根 → VERSION),60s 缓存;
// 服务没起或查询失败回退 terminal/current
const RUNVER_CACHE = { at: 0, ver: '' };
async function runningControlVersion() {
  if (Date.now() - RUNVER_CACHE.at < 60000) return RUNVER_CACHE.ver;
  let ver = '';
  try {
    const { execFile } = require('child_process');
    const ps = `$c = Get-NetTCPConnection -LocalPort ${SERVICES.strata.port} -State Listen -ErrorAction Stop | Select-Object -First 1; (Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess)).CommandLine`;
    const out = await new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 5000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout)))));
    // cmdline 形如 "<python.exe> <server.py> --args":按空白切出 server.py 那个实参,
    // 其目录上两级才是 Control 根。旧正则抓了含 python.exe 的整段前缀,VERSION 读取必失败回退旧版
    const serverPy = String(out).trim().split(/\s+/).find(t => /[\\/]serve[\\/]server\.py$/i.test(t));
    if (serverPy) ver = fs.readFileSync(path.join(path.dirname(path.dirname(serverPy)), 'VERSION'), 'utf8').trim();
  } catch { }
  if (!ver) { try { ver = fs.readFileSync(path.join(STRATA_TERMINAL, 'current', 'VERSION'), 'utf8').trim(); } catch { } }
  RUNVER_CACHE.at = Date.now(); RUNVER_CACHE.ver = ver;
  return ver;
}
// 本地版本显示(不走网络、不依赖 feed):running = 运行中 server 的真实代码版本;
// installed = components/control/active.json 记录的已装版本;引擎版本由 server 自报 metrics
async function localVersions() {
  const out = { controlRunning: '', controlInstalled: '' };
  try {
    out.controlInstalled = String(JSON.parse(fs.readFileSync(path.join(STRATA_CONTROL_DIR, 'active.json'), 'utf8')).version || '');
  } catch {
    try {
      const dirs = fs.readdirSync(STRATA_CONTROL_DIR).filter(d => /^\d+\.\d+\.\d+$/.test(d)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      out.controlInstalled = dirs[0] || '';
    } catch { }
  }
  out.controlRunning = await runningControlVersion();
  return out;
}
// --output json 的 stdout 可能夹杂讯行:从第一个 { 起解析,失败返回 null
function parseUpdateCheck(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  if (i < 0) return null;
  try { const v = JSON.parse(s.slice(i)); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
// 有无可用更新:Control 可更新,或任一模型引擎不是 current
function updateAvailable(check) {
  if (!check || typeof check !== 'object') return false;
  if (check.control && check.control.status === 'available') return true;
  return Array.isArray(check.shape_engines) && check.shape_engines.some(e => e && e.status !== 'current');
}
// 跑 strata update <args>:cmd.exe /c strata.cmd;收集 stdout+stderr;超时 kill。
// 返回 { code, output, error };spawn 失败/超时 code 为 null,error 有值。
function runStrataUpdate(args, { spawnImpl, killTreeImpl, env, timeoutMs = 90000, onOutput } = {}) {
  return new Promise(resolve => {
    let child, out = '', done = false, timer = null;
    const finish = (code, error) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      resolve({ code, output: out.slice(-20000), error: error || '' });
    };
    try {
      const doSpawn = spawnImpl || ((file, a, opts) => cpSpawn(file, a, opts));
      child = doSpawn('cmd.exe', ['/c', strataCli(), ...args], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(env || {}) },
      });
    } catch (err) { finish(null, String((err && err.message) || err)); return; }
    const onData = d => { const s = String(d); out += s; if (onOutput) try { onOutput(s); } catch { } };
    child.stdout && child.stdout.on('data', onData);
    child.stderr && child.stderr.on('data', onData);
    child.on('error', err => finish(null, String((err && err.message) || err)));
    // 等 close 不等 exit:exit 可能先于 stdio 排空触发,尾块(往往正是 JSON 的结尾)会丢
    child.on('close', code => finish(code, ''));
    timer = setTimeout(() => {
      // 按进程树杀:child.kill() 只杀 cmd.exe,真正的 strata 进程会变孤儿
      try {
        if (child.pid) (killTreeImpl || defaultKillTree)(child.pid);
        else { try { child.kill(); } catch { } }
      } catch { try { child.kill(); } catch { } }
      finish(null, 'timeout');
    }, timeoutMs);
  });
}

module.exports = { SERVICES, WHICH, CLASH, CLASH_EXE, CLASH_IMAGES, parsePidFromNetstat, probeHealth, probePort, readTail, createManager, proxyEnvFor, strataActive, hindsightOrphan, parseEnvBat, launchArgs, isStrataBusy, termActive, STRATA_CFG, HINDSIGHT_DIR, strataCli, parseUpdateCheck, updateAvailable, runStrataUpdate, localVersions, scanModelConfigs, orderedModels, resolveActiveModel, isHindsightSpawn };