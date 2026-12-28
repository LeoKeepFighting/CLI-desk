const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu, nativeTheme, protocol, net, screen, Tray, nativeImage } = require('electron');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const pty = require('node-pty');
const scanner = require('./scanner');
const services = require('./services');

// ---------- 崩溃捕获 ----------
// 2026-12-28 11:30 主进程 exit 1 退出但堆栈无存档(无窗口启动 stderr 丢弃,
// 默认报错弹窗文本不落盘)。这里把 uncaughtException/unhandledRejection 落盘
// 到 logs/cli-desk-crash.log,然后照旧弹窗并退出(与原默认行为一致:弹窗→exit 1)。
const CRASH_LOG = path.join(__dirname, '..', 'logs', 'cli-desk-crash.log');
function crashLog(kind, err) {
  const detail = err && err.stack ? err.stack : String(err);
  try {
    fs.mkdirSync(path.dirname(CRASH_LOG), { recursive: true });
    fs.appendFileSync(CRASH_LOG, '[' + new Date().toISOString() + '] ' + kind + '\n' + detail + '\n');
  } catch { }
}
function handleFatal(kind, err) {
  crashLog(kind, err);
  try {
    dialog.showMessageBoxSync({
      type: 'error',
      title: '主进程错误(已记录)',
      message: '主进程发生未捕获错误,堆栈已写入 logs\\cli-desk-crash.log',
      detail: String((err && err.message) || err),
    });
  } catch { }
  app.exit(1);
}
process.on('uncaughtException', (err) => handleFatal('uncaughtException', err));
process.on('unhandledRejection', (reason) =>
  handleFatal('unhandledRejection', reason instanceof Error ? reason : new Error('Unhandled rejection: ' + String(reason))));

// ---------- 配置 ----------
// 应用名决定配置目录（%APPDATA%CLI-desk）。从旧名字升级上来时，把旧配置搬过来一次。
const LEGACY_USERDATA = ['Claude 会话台'];
const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');
if (!fs.existsSync(CONFIG_FILE)) {
  for (const name of LEGACY_USERDATA) {
    const old = path.join(app.getPath('appData'), name, 'config.json');
    try { fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true }); fs.copyFileSync(old, CONFIG_FILE); break; } catch { }
  }
}
const DEFAULT_CONFIG = {
  pinned: [],          // 置顶项目（normCwd）
  projectOrder: [],    // 项目的固定顺序（normCwd）；新项目插到最前面，之后不再随活跃度变动
  hidden: [],          // 隐藏项目（normCwd）
  extraProjects: [],   // 手动添加、可能还没有会话的目录（原始路径）
  collapsed: {},       // normCwd -> true 表示折叠
  aliases: {},         // sessionId -> 本地自定义名字
  archived: [],        // 已归档的会话 ID（只是本工具里隐藏，不动 Claude 的文件）
  pinnedSessions: [],  // 置顶的会话 ID
  showScripted: false, // 是否显示 claude -p / SDK 脚本会话
  showHidden: false,
  claudeArgs: '--dangerously-skip-permissions', // 每次启动 claude 附加的参数（默认跳过权限确认）
  fontSize: 14,
  sidebarWidth: 288,
  sidebarCollapsed: false,
  appearance: 'system',   // system | light | dark
  palette: 'classic',     // classic(旧版米色) | modern(新版中性灰)
  syncClaudeTheme: true,  // 让 claude 自己的配色跟随应用浅/深色
  showUsage: true,        // 侧边栏显示 5 小时 / 每周额度
  qlRecentFiles: [],      // 速览窗里最近打开过的文件（最多 5 条）
  linkTarget: 'quicklook', // 网页链接打开方式：quicklook 速览窗 | system 系统浏览器
  statuslineRefresh: 1,    // 状态栏跟随窗口宽度重排的检查间隔（秒），0 = 关闭；只对 Windows 生效
  remoteEnabled: false,   // 手机远程 sidecar 开关
  remoteToken: '',        // 配对 token（生成一次持久化，跨重启稳定）
  remotePort: 38231,      // sidecar 默认端口
  modelOrder: [],         // 模型浮窗拖动顺序（run config id 数组；空=按扫描序）
  modelSelected: '',      // 显式选中的模型 id；空=用排序后第一名
};
let config = { ...DEFAULT_CONFIG };
try { config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch { }
function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}
if (config.openLinksInEgo === false && !config.linkTargetMigrated) { config.linkTarget = 'system'; config.linkTargetMigrated = true; }
// 一次性迁移：ego 独立窗口选项已拆除，老配置 linkTarget=ego 归一为速览窗
if (config.linkTarget === 'ego') { config.linkTarget = 'quicklook'; try { saveConfig(); } catch { } }
// 一次性迁移：老配置里启动参数为空的，补上默认的跳过权限参数；之后用户手动清空也不会再加回来
if (!config.argsDefaultApplied) {
  if (!String(config.claudeArgs || '').trim()) config.claudeArgs = DEFAULT_CONFIG.claudeArgs;
  config.argsDefaultApplied = true;
  try { saveConfig(); } catch { }
}

// ---------- 找 claude 可执行文件 ----------
function findClaude() {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter);
  dirs.push(path.join(os.homedir(), '.local', 'bin'));
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, 'claude' + e);
      try { if (fs.statSync(p).isFile()) return p; } catch { }
    }
  }
  return null;
}
const CLAUDE = findClaude();

// 如果本工具是从某个 Claude Code 会话里启动的，会继承那个会话的标记变量，
// 导致新开的 claude 以为自己是子会话（不保存对话记录等）。这里把它们去掉。
const SESSION_MARKER_VARS = [
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
];
function childEnv() {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const k of Object.keys(env)) {
    if (SESSION_MARKER_VARS.includes(k.toUpperCase())) delete env[k];
  }
  // Clash 在跑 → 新会话自动走代理;本地地址由 NO_PROXY 直连
  try {
    if (svcManager && svcManager.snapshot().clash.state === 'up') Object.assign(env, services.proxyEnvFor(true));
  } catch { /* 未初始化时不注入 */ }
  return env;
}

function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s || ''))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// ---------- 主题 ----------
nativeTheme.themeSource = config.appearance || 'system';
function isDark() { return nativeTheme.shouldUseDarkColors; }
// ---------- 状态栏：跟随窗口宽度重排 ----------
// Claude Code 在终端变窄 / 变宽后不会重跑 statusLine（anthropics/claude-code#76988），
// 按旧宽度生成的一行会被它截成 "…"。官方给的办法是 statusLine.refreshInterval 定时重跑；
// 但完整跑一次状态栏命令（claude-hud）要拉起 bash→cmd→node→git 好几个进程，约 0.5 秒。
// 所以给本工具启动的会话套一层缓存：宽度和会话数据都没变时直接输出上次结果，
// 只有变了才跑用户原来的命令。只读用户的 settings，不改任何全局配置。
const SL_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'CLI-desk', 'statusline');
const SL_CACHE = path.join(SL_DIR, 'cache');
const sha1 = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const toBashPath = p => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
function readJsonObj(file) {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}
function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch { }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file); // 原子替换，Claude 不会读到写了一半的文件
}
const validStatusLine = sl => (sl && typeof sl === 'object' && !Array.isArray(sl) && sl.type === 'command'
  && typeof sl.command === 'string' && sl.command.trim()) ? sl : null;
// 按 Claude 的优先级找出这个目录实际生效的 statusLine：项目本地 > 项目 > 用户
function effectiveStatusLine(dir) {
  const userDir = process.env.CLAUDE_CONFIG_DIR ? expandHome(process.env.CLAUDE_CONFIG_DIR.trim()) : path.join(os.homedir(), '.claude');
  const files = dir ? [path.join(dir, '.claude', 'settings.local.json'), path.join(dir, '.claude', 'settings.json')] : [];
  files.push(path.join(userDir, 'settings.json'));
  for (const f of files) {
    const s = readJsonObj(f);
    if (s && 'statusLine' in s) return validStatusLine(s.statusLine);
  }
  return null;
}
// 生成缓存层脚本（Claude 用 Git Bash 的 `bash -c` 执行命令，这里用 `.` 载入，不多开进程）
function statuslineWrapper(inner) {
  const file = path.join(SL_DIR, `wrap-${sha1(inner)}.sh`);
  const cache = toBashPath(SL_CACHE);
  const script = [
    '# CLI-desk 自动生成，请勿手改。',
    '# Claude Code 改变窗口宽度后不会重跑 statusLine，旧的一行会被截成 "…"。CLI-desk 给会话加了',
    '# refreshInterval 定时重跑；这里在宽度（COLUMNS）和会话数据都没变时直接输出上次的结果，',
    '# 变了才运行你原来的状态栏命令（见本文件末尾的 { } 里），避免每秒都完整跑一次。',
    'ccs_in=; IFS= read -r -d \'\' ccs_in',
    // 会话时长每次都变，不参与比较；其余字段在空闲时保持不变
    'ccs_key=$ccs_in',
    'if [[ $ccs_key =~ ^(.*)\\"total_duration_ms\\":[[:space:]]*[0-9.]+(.*)$ ]]; then ccs_key=${BASH_REMATCH[1]}${BASH_REMATCH[2]}; fi',
    'ccs_key="${COLUMNS:-0}|$ccs_key"',
    'ccs_sid=',
    'if [[ $ccs_in =~ \\"session_id\\":[[:space:]]*\\"([A-Za-z0-9._-]+)\\" ]]; then ccs_sid=${BASH_REMATCH[1]}; fi',
    `ccs_kf=${shq(cache)}/$ccs_sid.key; ccs_of=${shq(cache)}/$ccs_sid.out`,
    'if [[ -n $ccs_sid && -f $ccs_kf && -f $ccs_of ]]; then',
    '  ccs_old=; IFS= read -r -d \'\' ccs_old < "$ccs_kf"',
    '  if [[ $ccs_old == "$ccs_key" ]]; then ccs_out=; IFS= read -r -d \'\' ccs_out < "$ccs_of"; printf \'%s\' "$ccs_out"; exit 0; fi',
    'fi',
    // 末尾补一个 x 再去掉，保留命令输出结尾的换行；ccs_rc 是原命令的退出码
    'ccs_out=$(printf \'%s\' "$ccs_in" | {',
    inner,
    '}; ccs_rc=$?; printf x; exit $ccs_rc)',
    'ccs_rc=$?',
    'ccs_out=${ccs_out%x}',
    'printf \'%s\' "$ccs_out"',
    // 先清空 key 再写 out、最后写 key：中途被 Claude 取消也不会出现 key 和 out 对不上
    'if [[ $ccs_rc -eq 0 && -n $ccs_sid && -n $ccs_out ]]; then : > "$ccs_kf" 2>/dev/null && printf \'%s\' "$ccs_out" > "$ccs_of" && printf \'%s\' "$ccs_key" > "$ccs_kf"; fi 2>/dev/null',
    'exit $ccs_rc',
    '',
  ].join('\n');
  fs.mkdirSync(SL_CACHE, { recursive: true });
  writeIfChanged(file, script);
  return '. ' + shq(toBashPath(file));
}
// 给会话用的 statusLine：用户原来的配置 + 定时重跑 + 缓存层。没配状态栏、关掉了、或非 Windows 时不碰。
function sessionStatusLine(dir) {
  const every = Number(config.statuslineRefresh);
  if (process.platform !== 'win32' || !(every >= 1)) return null; // 缓存层是 Git Bash 语法，只在 Windows 上验证过
  const base = process.env.CCS_STATUSLINE_COMMAND
    ? { type: 'command', command: process.env.CCS_STATUSLINE_COMMAND } // 自检用
    : effectiveStatusLine(dir);
  if (!base) return null;
  try {
    const own = Number(base.refreshInterval);
    return { ...base, command: statuslineWrapper(base.command), refreshInterval: own >= 1 ? Math.min(own, every) : every };
  } catch { return null; }
}
// 清掉一周没用过的缓存（会话结束后就没用了）
function pruneStatuslineCache() {
  try {
    const cutoff = Date.now() - 7 * 864e5;
    for (const f of fs.readdirSync(SL_CACHE)) {
      const p = path.join(SL_CACHE, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { }
    }
  } catch { }
}

// 每个会话的 --settings：配色（应用是浅色时 claude 也要用浅色，否则白字在米色背景上看不见）
// + 上面的状态栏。文件名取内容的哈希：不同项目内容不同，同时启动也不会互相覆盖。
// 只传给本工具启动的会话，不修改用户全局的 Claude 设置。Claude 只在启动时读一次这个文件。
function themeArgs(dir) {
  const settings = {};
  if (config.syncClaudeTheme !== false) settings.theme = isDark() ? 'dark' : 'light';
  const sl = sessionStatusLine(dir);
  if (sl) settings.statusLine = sl;
  // SessionStart hook: cli-desk 重启后自动恢复的会话自行接上重启前的任务，
  // 不用用户再问进度。脚本内部自己把关（仅 source=resume 且重启标记在 180s 内才输出）。
  settings.hooks = {
    SessionStart: [
      // 路径用正斜杠+引号：钩子命令经 sh 系 shell 执行，裸反斜杠会被当转义吃掉（2026-12-22 实测）
      { hooks: [{ type: 'command', command: 'node "E:/Workstation/05-scripts/cli-desk-resume-continue.mjs"', timeout: 10 }] },
    ],
  };
  try {
    const json = JSON.stringify(settings);
    const file = path.join(app.getPath('userData'), `claude-session-${sha1(json)}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeIfChanged(file, json);
    return ['--settings', file];
  } catch { return []; }
}
const BG = {
  classic: { light: '#faf9f5', dark: '#262624' },
  modern: { light: '#fcfcfb', dark: '#151515' },
};
function windowBg() { return (BG[config.palette] || BG.classic)[isDark() ? 'dark' : 'light']; }
nativeTheme.on('updated', () => {
  if (win && !win.isDestroyed()) win.setBackgroundColor(windowBg());
  send('theme:updated', isDark());
});

// ---------- 终端进程 ----------
const terms = new Map(); // termId -> { proc, buf, timer }
let win = null;

function send(ch, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, ...args);
}

function spawnClaude({ termId, cwd, args, cols, rows, autoContinue, sessionId = '' }) {
  let dir = cwd;
  let warn = null;
  if (!dir || !fs.existsSync(dir)) {
    warn = `\x1b[33m[提示] 原工作目录不存在：${cwd}\r\n已改为在用户目录启动。\x1b[0m\r\n`;
    dir = os.homedir();
  }
  const fullArgs = [...themeArgs(dir), ...splitArgs(config.claudeArgs), ...args];
  let file = CLAUDE, argv = fullArgs;
  if (!CLAUDE) {
    file = process.env.ComSpec || 'cmd.exe';
    argv = ['/c', 'claude', ...fullArgs];
  } else if (/\.(cmd|bat)$/i.test(CLAUDE)) {
    file = process.env.ComSpec || 'cmd.exe';
    argv = ['/c', CLAUDE, ...fullArgs];
  }
  const proc = pty.spawn(file, argv, {
    name: 'xterm-256color',
    cols: cols || 120,
    rows: rows || 30,
    cwd: dir,
    // CLI_DESK_TERM_ID: 桥 CLI 在会话内运行时自动继承，用于 view↔终端绑定（计划② Task 1）
    env: { ...childEnv(), CLI_DESK_TERM_ID: termId },
    useConpty: true,
  });
  // sessionId：手机远程会话对账用（验收#4）
  const t = { proc, buf: '', timer: null, lastOut: 0, recent: '', rzAt: 0, cwd: dir, ring: createRing(), wq: createSerial(), sessionId };
  terms.set(termId, t);
  // cwd 回退警告也要进 ring/广播：手机建会话撞上过期路径时，手机侧能看到"已回退主目录"，
  // 否则手机只看到 Claude 在 home 里跑、毫无线索（评审 Important #1）
  if (warn) { send('pty:data', termId, warn); t.ring.append(warn); remoteServer && remoteServer.broadcast(termId, warn); }
  // resume 首字节遥测（issue 02"手动 resume 空白"的二分位）：日志里缺 firstData 行
  // = PTY 始终没吐数据（claude 侧）；有 firstData 仍空白 = 转发/渲染侧丢数据。
  const t0Spawn = Date.now();
  const isResume = args[0] === '--resume';
  let firstData = false;
  proc.onData(data => {
    if (isResume && !firstData) {
      firstData = true;
      acDbg('resume firstData pid=' + proc.pid + ' +' + (Date.now() - t0Spawn) + 'ms len=' + data.length);
    }
    // 合并 16ms 内的输出再发给渲染进程，减少 IPC 次数
    t.lastOut = Date.now(); // 停止守卫用:最近是否有任务在活动
    t.ring.append(data); // 手机远程：环形缓冲（回放用，Task 7 接线）
    remoteServer && remoteServer.broadcast(termId, data); // 手机远程：实时流
    t.recent = (t.recent + data).slice(-2048); // 哨兵环形缓冲：arm() 时立查（见 scheduleAutoContinue）
    t.buf += data;
    // resize 后的 settle 窗口内不合并：ConPTY 的旧尺寸重画帧和新尺寸重画帧是相隔几十 ms 的
    // 两次写入，16ms 合并可能把两帧并进同一个 chunk；渲染进程把整 chunk 按旧尺寸写完才切尺寸，
    // chunk 里的新尺寸帧就失去修复作用，缓冲区留下旧宽度行，缩窄后被重新折行 = 持续乱码
    // （2026-12-23 ql-diag seq=3 实测：合并轮乱码、分帧轮干净）。窗口内逐段独立发 chunk
    // 保帧边界；窗口外照旧 16ms 合并减少 IPC 次数。
    if (t.rzAt && Date.now() - t.rzAt < 300) {
      if (t.timer) { clearTimeout(t.timer); t.timer = null; }
      const chunk = t.buf; t.buf = '';
      send('pty:data', termId, chunk);
    } else if (!t.timer) {
      t.timer = setTimeout(() => {
        t.timer = null;
        const chunk = t.buf; t.buf = '';
        send('pty:data', termId, chunk);
      }, 16);
    }
  });
  proc.onExit(({ exitCode }) => {
    if (isResume) acDbg('resume exit pid=' + proc.pid + ' code=' + exitCode + ' after=' + (Date.now() - t0Spawn) + 'ms firstData=' + firstData);
    if (t.timer) { clearTimeout(t.timer); t.timer = null; }
    if (t.buf) { send('pty:data', termId, t.buf); t.buf = ''; }
    remoteServer && remoteServer.closeSession(termId, exitCode); // 手机远程：告知手机侧会话已结束
    terms.delete(termId);
    send('pty:exit', termId, exitCode);
  });
  if (autoContinue) scheduleAutoContinue(t);
}

// 重启后自动接任务的下半段：SessionStart 钩子只注入上下文、不触发对话轮次，
// 恢复出来的 TUI 会一直静等输入（2026-12-22 实测）。这里在确认 TUI 就绪（输入框
// 页脚特征串出现）后从 PTY 注入一条自动续接消息，让恢复的会话真的跑一轮。
// 范围控制：只有渲染进程开机自动恢复的"重启前活跃会话"才带 autoContinue 标志
// （用户手动点开的会话不注入，2026-12-22 用户报过误注入其他会话）。
// marker 用轮询等：渲染进程恢复可能比重启脚本写 marker 更早，一次性检查会漏。
const RESTART_MARKER = 'E:\\Workstation\\06-data\\cli-desk-restart.marker';
const AC_DBG = 'E:\\Workstation\\99-temp\\auto-continue.log';
function acDbg(m) { try { fs.appendFileSync(AC_DBG, '[' + new Date().toISOString() + '] ' + m + '\n'); } catch { } }
function scheduleAutoContinue(t) {
  const MSG = '[cli-desk 自动续接] 系统重启完成，请继续重启前被中断的任务（见 SessionStart 钩子上下文与转录末尾）；完成后用中文简短汇报。';
  // TUI 渲染页脚时词间插着光标移动转义符（"(shift+tab\x1b[1Cto\x1b[1Ccycle)"），
  // 完整短语在字节流里永远不连续出现，原哨兵 'shift+tab to cycle' 实测永远匹配不上、
  // 每次都靠 20s 兜底（2026-12-22 受控抓包证实）。改用连续子串 'shift+tab'：
  // TUI 就绪后 ~0.3s 即出现，注入能快 20 秒。20s 兜底保留。
  const SENTINEL = 'shift+tab';
  let fired = false;
  const fire = (how) => {
    if (fired) return;
    fired = true;
    acDbg('fire(' + how + ') pid=' + t.proc.pid);
    // 两段式写入：MSG+'\r' 同一 chunk 发出会被 TUI 当"粘贴"处理，尾部 \r 被粘贴
    // 逻辑吞掉，消息停在输入框不提交（2026-12-22 CDP 抓包证实：fire 后输入框有
    // 文本但轮次始终不跑；事后单独补发一个 \r 立即提交）。先发消息，400ms 后单独发 \r。
    try {
      t.proc.write(MSG);
      setTimeout(() => { try { t.proc.write('\r'); } catch (e) { acDbg('write CR err: ' + e.message); } }, 400);
    } catch (e) { acDbg('write err: ' + e.message); }
  };
  let armed = false;
  const arm = () => {
    if (armed || fired) return;
    armed = true;
    acDbg('armed pid=' + t.proc.pid);
    // TUI 可能在 arm 之前就绑好了（轮询粒度 2s，TUI 就绪约 1-2s）：页脚哨兵可能
    // 已经流过去，watcher 挂上时永远等不到，只能干等 20s 兜底。先查环形缓冲，
    // 命中立即发（sentinel-early），否则再挂 watcher + 兜底。
    if ((t.recent || '').includes(SENTINEL)) { fire('sentinel-early'); return; }
    let tail = '';
    t.proc.onData(data => {
      if (fired) return;
      tail = (tail + data).slice(-400); // 哨兵串可能跨 chunk，攒尾部再匹配
      if (tail.includes(SENTINEL)) fire('sentinel');
    });
    setTimeout(() => fire('fallback'), 20000); // 兜底：哨兵始终没出现时 20s 强注（丢了也比静默强）
  };
  acDbg('spawn autoContinue pid=' + t.proc.pid);
  const t0 = Date.now();
  const poll = setInterval(() => {
    let fresh = false;
    try {
      const age = Date.now() - fs.statSync(RESTART_MARKER).mtimeMs;
      fresh = age >= 0 && age <= 180000;
    } catch { }
    if (fresh) { clearInterval(poll); acDbg('poll: marker fresh, arming'); arm(); }
    else if (Date.now() - t0 > 45000) { clearInterval(poll); acDbg('poll: 45s, no fresh marker, giving up'); }
  }, 2000);
}

ipcMain.handle('pty:resume', (_e, { termId, sessionId, cwd, cols, rows, autoContinue }) => {
  acDbg('pty:resume sid=' + sessionId + ' autoContinue=' + !!autoContinue + ' cols=' + cols + ' rows=' + rows + ' cwd=' + cwd);
  spawnClaude({ termId, cwd, args: ['--resume', sessionId], cols, rows, autoContinue: !!autoContinue, sessionId });
});
ipcMain.handle('pty:new', (_e, { termId, cwd, cols, rows }) => {
  // 预先指定会话 ID，这样新会话写入磁盘后能和这个标签页对上
  const sessionId = crypto.randomUUID();
  spawnClaude({ termId, cwd, args: ['--session-id', sessionId], cols, rows, sessionId });
  return sessionId;
});
ipcMain.on('pty:write', (_e, termId, data) => { terms.get(termId)?.proc.write(data); });
ipcMain.on('pty:resize', (_e, termId, cols, rows) => {
  const t = terms.get(termId);
  if (t) t.rzAt = Date.now();
  if (t && cols > 0 && rows > 0) {
    try {
      t.proc.resize(cols, rows);
    } catch { }
  }
});
ipcMain.handle('pty:kill', (_e, termId) => {
  const t = terms.get(termId);
  if (t) { try { t.proc.kill(); } catch { } terms.delete(termId); }
});

// ---------- 手机远程（sidecar） ----------
const { createRing } = require('./remote-ring');
const { createRemoteServer } = require('./remote-server');
const { qrSvg } = require('./remote-qr');
const { lastSnippet, pickLanIp, allocTermId, pairUrl } = require('./remote-util');
const { createSerial } = require('./remote-serial');
const transcript = require('./remote-transcript');
let remoteServer = null;
let remoteStarting = null;   // start() promise，pair-info 等待用
let remoteUrl = null;        // start 成功后的 url（http://host:port/）
let remoteHost = null;       // 绑定的局域网 IP
let remoteGen = 0;           // 世代号：teardown 时 +1，让启动中的 srv 在 .then 里发现世代不符自行停止（评审 Important #3）
function remoteLog(m) { console.log('[remote] ' + m); }
function buildRemoteCtx() {
  return {
    listSessions: () => {
      // 全量会话列表（验收#4）：与桌面左侧边栏一致——scanner 全量会话减去已归档/隐藏项目/脚本会话；
      // 在跑的标 live 带 termId；历史会话 termId=null（手机点按 → POST /api/resume 拉起）。按最近活动排序。
      const archived = new Set(config.archived || []);
      const hidden = config.showHidden ? null : new Set(config.hidden || []);
      const live = new Map(); // sessionId -> { termId, lastOut }
      for (const [termId, t] of terms) if (t.sessionId) live.set(t.sessionId, { termId, lastOut: t.lastOut || 0 });
      const out = [];
      const seen = new Set();
      for (const s of scanner.scan()) {
        if (archived.has(s.id)) continue;
        if (hidden && hidden.has(scanner.normCwd(s.cwd))) continue;
        if (s.scripted && !config.showScripted) continue;
        seen.add(s.id);
        const lv = live.get(s.id);
        const t = lv ? terms.get(lv.termId) : null;
        out.push({
          sessionId: s.id,
          termId: t ? lv.termId : null,
          cwd: s.cwd || '',
          title: s.title || '',
          snippet: t ? lastSnippet(t.recent || '') : (s.lastPrompt || s.firstPrompt || ''),
          lastOut: t ? (t.lastOut || 0) : (s.updatedAt || 0),
          live: !!t,
        });
      }
      // 刚新建、jsonl 还没落盘的活跃会话也要在列（否则手机新建的会话从列表消失）
      for (const [termId, t] of terms) {
        if (t.sessionId && (seen.has(t.sessionId) || archived.has(t.sessionId))) continue;
        out.push({ sessionId: t.sessionId || null, termId, cwd: t.cwd || '', title: '', snippet: lastSnippet(t.recent || ''), lastOut: t.lastOut || 0, live: true });
      }
      out.sort((a, b) => (b.lastOut || 0) - (a.lastOut || 0));
      return out;
    },
    listProjects: () => {
      const seen = new Set(), out = [];
      for (const s of scanner.scan()) { const k = scanner.normCwd(s.cwd); if (!seen.has(k)) { seen.add(k); out.push({ cwd: s.cwd }); } }
      for (const p of config.extraProjects || []) { const k = scanner.normCwd(p); if (!seen.has(k)) { seen.add(k); out.push({ cwd: p }); } }
      return out;
    },
    createSession: (cwd, prompt) => {
      const termId = allocTermId(terms.keys());
      const sessionId = crypto.randomUUID();
      spawnClaude({ termId, cwd, args: ['--session-id', sessionId], cols: 80, rows: 24, sessionId });
      if (prompt) injectWhenReady(terms.get(termId), prompt);
      return { termId };
    },
    resumeSession: sessionId => {
      // 手机点按历史会话（验收#4）：已在跑 → 直连原 termId（不重复起进程）；
      // 没在跑 → --resume 拉起（与桌面侧边栏点会话同语义）。未知/已归档 → null（404）。
      const s = scanner.scan().find(x => x.id === sessionId);
      if (!s || (config.archived || []).includes(sessionId)) return null;
      for (const [termId, t] of terms) if (t.sessionId === sessionId) return { termId };
      const termId = allocTermId(terms.keys());
      spawnClaude({ termId, cwd: s.cwd, args: ['--resume', sessionId], cols: 80, rows: 24, sessionId });
      return { termId };
    },
    replay: termId => (terms.get(termId) && terms.get(termId).ring.replay()) || '',
    writeInput: (termId, data) => {
      const t = terms.get(termId);
      if (!t) return;
      // 两步写入红线：msg 与 \r 分 chunk，隔 400ms；经 per-session 串行队列，
      // 连发两条不交错合并（评审 Important #2）。scheduleAutoContinue 自身写入不经此队列（红线，不动）。
      t.wq(() => new Promise(resolve => {
        try { t.proc.write(data); } catch (e) { remoteLog('write err: ' + e.message); return resolve(); }
        setTimeout(() => { try { t.proc.write('\r'); } catch (e) { remoteLog('CR err: ' + e.message); } resolve(); }, 400);
      }));
    },
    hasSession: termId => terms.has(termId),
    getTranscript: termId => {
      // 记录视图（独立滚动需求）：termId → 会话 jsonl 转录条目，手机原生滚动纯本地、零发终端。
      // sessionId 走白名单校验防路径穿越；新会话还没落盘 → 空数组（200）；未知 → null（404）。
      const t = terms.get(termId);
      const sid = t && t.sessionId;
      if (!sid || !/^[A-Za-z0-9-]+$/.test(sid)) return null;
      let dirs;
      try { dirs = fs.readdirSync(scanner.PROJECTS_DIR); } catch (e) { return null; }
      for (const d of dirs) {
        const f = path.join(scanner.PROJECTS_DIR, d, sid + '.jsonl');
        if (fs.existsSync(f)) return transcript.readTranscript(f);
      }
      return null;
    },
  };
}
// TUI 就绪后注入（哨兵模式复制自 scheduleAutoContinue 的核心，去掉重启 marker 轮询；
// 两处刻意并存不去重——scheduleAutoContinue 已生产验证，改一处想另一处）
const INJECT_SENTINEL = 'shift+tab';
function injectWhenReady(t, msg) {
  if (!t) return;
  let fired = false;
  const fire = how => {
    if (fired) return; fired = true;
    remoteLog('inject fire(' + how + ') pid=' + (t.proc && t.proc.pid));
    // 与 writeInput 共用串行队列：prompt 注入与用户追加输入不交错合并（评审 Important #2 次生场景）
    t.wq(() => new Promise(resolve => {
      try { t.proc.write(msg); } catch (e) { remoteLog('write err: ' + e.message); return resolve(); }
      setTimeout(() => { try { t.proc.write('\r'); } catch (e) { remoteLog('CR err: ' + e.message); } resolve(); }, 400);
    }));
  };
  if ((t.recent || '').includes(INJECT_SENTINEL)) { fire('sentinel-early'); return; }
  let tail = '';
  t.proc.onData(data => {
    if (fired) return;
    tail = (tail + data).slice(-400);
    if (tail.includes(INJECT_SENTINEL)) fire('sentinel');
  });
  setTimeout(() => fire('fallback'), 20000);
}
function ensureRemote() {
  if (remoteServer || remoteStarting) return remoteStarting;
  if (!config.remoteEnabled) return null;
  const ip = pickLanIp();
  if (!ip) { remoteLog('无局域网 IPv4，远程不启动'); return null; }
  if (!config.remoteToken) { config.remoteToken = crypto.randomBytes(24).toString('base64url'); saveConfig(); }
  const srv = createRemoteServer({
    host: ip, port: config.remotePort,
    getToken: () => config.remoteToken,
    ctx: buildRemoteCtx(), log: remoteLog,
  });
  const gen = remoteGen;
  remoteStarting = srv.start()
    .then(url => {
      if (gen !== remoteGen || !config.remoteEnabled) { // 启动窗口内被关：自行停止，别留僵尸监听（评审 Important #3）
        remoteLog('启动完成但已被关闭，自行停止');
        srv.stop().catch(() => { });
        return null;
      }
      remoteServer = srv; remoteUrl = url; remoteHost = ip; remoteStarting = null; remoteLog('listening ' + url); return url;
    })
    .catch(e => { if (gen === remoteGen) remoteStarting = null; remoteLog('启动失败(端口占用?): ' + ((e && e.message) || e)); return null; });
  return remoteStarting;
}
function teardownRemote() {
  remoteGen++; // 启动中的 srv 会在 .then 里发现世代不符并自行 stop（评审 Important #3）
  const srv = remoteServer;
  remoteServer = null; remoteStarting = null; remoteUrl = null; remoteHost = null;
  if (srv) srv.stop().catch(() => { });
}
function remotePairInfo() {
  if (!config.remoteEnabled) { config.remoteEnabled = true; saveConfig(); }
  // Promise.resolve 包一层：ensureRemote 在"已启动/不可启动"时返回 null
  return Promise.resolve(ensureRemote()).then(() => {
    const full = remoteUrl ? pairUrl(remoteHost, config.remotePort, config.remoteToken) : null;
    return { enabled: !!config.remoteEnabled, url: full, qrSvg: full ? qrSvg(full) : '', token: config.remoteToken };
  });
}
ipcMain.handle('remote:state', () => ({ enabled: !!config.remoteEnabled, url: remoteUrl }));
ipcMain.handle('remote:set-enabled', (_e, on) => {
  if (on) {
    config.remoteEnabled = true; saveConfig();
    // Promise.resolve 包一层：无局域网 IP 时 ensureRemote() 返回 null，直接 .then 会 TypeError
    return Promise.resolve(ensureRemote()).then(() => ({ enabled: true }));
  }
  config.remoteEnabled = false; saveConfig(); teardownRemote(); return { enabled: false };
});
ipcMain.handle('remote:pair-info', () => remotePairInfo());
ipcMain.handle('remote:regenerate-token', () => {
  config.remoteToken = crypto.randomBytes(24).toString('base64url'); saveConfig();
  if (remoteServer) remoteServer.kickAll('token 已重新生成');
  return remotePairInfo();
});

// ---------- 后台服务(Strata / Hindsight) ----------
// 生命周期日志:启动序列/spawn/收养/超时/停止都记一行,出"引擎没拉起"类问题时可追溯。
// 放在项目目录(logs/ 已进 .git/info/exclude),不写 C 盘。
const SVC_LOG_FILE = path.join(__dirname, '..', 'logs', 'svc.log');
function svcLog(msg) {
  try {
    fs.mkdirSync(path.dirname(SVC_LOG_FILE), { recursive: true });
    fs.appendFileSync(SVC_LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
  } catch { /* 日志失败不影响主流程 */ }
}
// ---------- 模型选择(浮窗):run config 扫描 + 顺序/选中持久化 ----------
// run config 与 strata setup 同处(E:\Strata\install);启动时 launchArgs 按生效模型取路径。
// 审查 M6:定义放在 svcManager 之前——configFor 闭包引用 activeModel,不再依赖"仅 IPC 期调用"的顺序侥幸
const MODEL_INSTALL_DIR = path.dirname(services.STRATA_CFG);
function activeModel() {
  const configs = services.scanModelConfigs(MODEL_INSTALL_DIR);
  return {
    configs,
    active: services.resolveActiveModel(configs, config.modelOrder, config.modelSelected, services.STRATA_CFG),
  };
}
// Hindsight 由本进程 spawn 的时间戳(面板运行时长用;收养/重启 CLI-desk 后为 null → 显示"—")
let hsSpawnedByUsAt = null;
// ---------- 性能计数(P2,测量用;开销可忽略,无常驻副作用) ----------
// sessionsBroadcasts/sessionsNoop 由 M2(pushState)自增,其余此处各点自增。
const perf = { svcStatusEmitted: 0, trayRebuilds: 0, sessionsBroadcasts: 0, sessionsNoop: 0, svcDetailCalls: 0, metricsCalls: 0 };
ipcMain.handle('perf:stats', () => ({ ...perf, termsOpen: terms.size }));
const svcManager = services.createManager({
  onEvent: s => { perf.svcStatusEmitted++; send('svc:status', s); rebuildTrayMenu(); },
  log: svcLog,
  // strata 的 --config 跟随"生效模型"(浮窗选择);其余服务返回 undefined 维持缺省
  configFor: w => (w === 'strata' ? activeModel().active.path : undefined),
  // 与 services.defaultSpawn 同参数(detached/stdio ignore/windowsHide),只多一个记录点
  spawn: (file, args, opts) => {
    const r = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, ...(opts || {}) });
    if (services.isHindsightSpawn(args)) hsSpawnedByUsAt = Date.now();
    return r;
  },
});

// ---------- 系统托盘 ----------
// 关闭窗口 = 收进托盘(应用/引擎/会话都留后台),退出只能从托盘菜单;
// 托盘菜单带 Strata/Hindsight 状态行(svc 状态变化时重建)。
let tray = null;
let appQuitting = false; // true 时窗口 close 不再拦截隐藏,走真实退出

function svcStateLabel(snap, which) {
  const s = snap[which].state;
  return s === 'up' ? '运行中' : s === 'starting' ? '启动中' : s === 'error' ? '启动失败' : '未启动';
}

function rebuildTrayMenu() {
  if (!tray) return;
  perf.trayRebuilds++;
  const snap = svcManager.snapshot();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    { label: `Strata:${svcStateLabel(snap, 'strata')}`, enabled: false },
    { label: `Hindsight:${svcStateLabel(snap, 'hindsight')}`, enabled: false },
    { type: 'separator' },
    { label: '重启 CLI-desk', click: () => restartApp() },
    { label: '退出 CLI-desk', click: () => quitApp() },
  ]));
}

function showMainWindow() {
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function quitApp() {
  appQuitting = true;
  if (tray) { tray.destroy(); tray = null; }
  // 托盘退出 = 完全退出:引擎也停掉(停 Strata 会级联停 Hindsight)。
  // 点 X 收进托盘不同——那种情况下引擎继续跑。
  try { await svcManager.stop('strata'); } catch { }
  const win = BrowserWindow.getAllWindows()[0];
  if (win) win.close(); // → close 放行 → window-all-closed 清会话 → app.quit()
  else app.quit();
}

function restartApp() {
  // 重启 = 重新加载应用代码(改完 main.js/renderer 后用这个生效)。
  // 与"退出"不同:引擎不停,下次启动直接 adopt——快,也不打断正在跑的任务。
  appQuitting = true;
  if (tray) { tray.destroy(); tray = null; }
  app.relaunch({ args: [app.getAppPath()] });
  app.quit(); // → close 放行 → window-all-closed 清会话 → 退出后自动重新拉起
}

function createTray() {
  if (tray) return;
  // Windows 托盘用 .ico(多尺寸内嵌,高 DPI 下不糊)
  const img = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.ico'));
  svcLog(`tray: icon ${img.isEmpty() ? 'EMPTY(路径失效!)' : img.getSize().width + 'x' + img.getSize().height}`);
  tray = new Tray(img);
  tray.setToolTip('CLI-desk');
  rebuildTrayMenu();
  tray.on('click', showMainWindow);
}

ipcMain.handle('svc:get', () => svcManager.snapshot());
// 启动 = 手动:开 strata 走序列(先 strata 后 hindsight——hindsight 拿 strata 当提取模型);
// 单独起 hindsight 只剩"失败重试"一个入口(渲染层控制)。
ipcMain.handle('svc:start', (_e, which) => (which === 'strata' ? svcManager.sequence() : svcManager.start(which)));
ipcMain.handle('svc:stop', async (_e, which) => {
  // 只检查 Strata 是否忙(生成中或有排队);终端活动不算,否则聊天时永远停不了。
  let busy = false;
  try {
    const res = await fetch('http://127.0.0.1:8080/metrics', { signal: AbortSignal.timeout(2500) });
    busy = services.isStrataBusy(await res.json());
  } catch { /* 指标拿不到按不忙处理(fail-open) */ }
  if (busy) return { ok: false, reason: 'tasks', count: 1 };
  // 停 Strata 会级联停 Hindsight、打断生成中的对话——确认框把关(与"更新 Strata"确认同款)
  if (which === 'strata') {
    const r = await dialog.showMessageBox(BrowserWindow.getAllWindows()[0], {
      type: 'question', title: '停止 Strata', buttons: ['停止', '取消'], defaultId: 1, cancelId: 1,
      message: '停止 Strata?',
      detail: '会级联停止 Hindsight,正在生成的对话会中断。',
    });
    if (r.response !== 0) return { ok: false, reason: 'canceled' };
  }
  return svcManager.stop(which).then(() => ({ ok: true }));
});

// ---------- Strata 更新(手动:检查 → 确认 → 执行) ----------
// 状态全在这里,随 svcDetail 下发给面板(2s 轮询重绘不丢状态)
const strataUpdate = { checking: false, confirming: false, check: null, checkError: '', checkTime: 0, updating: false, output: '', result: null, progress: null, stage: '' };
// feed 在 GitHub:Clash 在跑才注入代理,否则直连(失败会原样报错进面板)
const updateProxyEnv = () => (svcManager.snapshot().clash.state === 'up' ? services.proxyEnvFor(true) : {});

async function svcDetail(which) {
  perf.svcDetailCalls++;
  const fetchJson = async url => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return { error: 'HTTP ' + res.status };
      return await res.json();
    } catch (err) { return { error: String((err && err.message) || err) }; }
  };
  if (which === 'strata') {
    // 日志路径跟随"生效模型"的 run config(不再是硬编码 STRATA_CFG)
    let logPath = '';
    try { logPath = String((readJsonObj(activeModel().active.path) || {}).log || ''); } catch { }
    return {
      metrics: await fetchJson('http://127.0.0.1:8080/metrics'),
      status: await fetchJson('http://127.0.0.1:8080/status'),
      versions: await services.localVersions(),
      log: logPath ? services.readTail(logPath) : '',
      update: { checking: strataUpdate.checking, check: strataUpdate.check, checkError: strataUpdate.checkError, checkTime: strataUpdate.checkTime, updating: strataUpdate.updating, output: strataUpdate.output, result: strataUpdate.result, progress: strataUpdate.progress, stage: strataUpdate.stage },
    };
  }
  // 记忆服务详情:健康/库列表照旧,新增版本、每库统计、最近会话、运行时长(全部可降级)
  const banks = await fetchJson('http://127.0.0.1:8888/v1/default/banks');
  const bankList = banks && Array.isArray(banks.banks) ? banks.banks : [];
  const bankStats = await Promise.all(bankList.map(b =>
    fetchJson(`http://127.0.0.1:8888/v1/default/banks/${encodeURIComponent(b.bank_id || b.name || b)}/stats`)));
  let sessions = null;
  const firstBank = bankList[0] && (bankList[0].bank_id || bankList[0].name);
  if (firstBank) {
    const s = await fetchJson(`http://127.0.0.1:8888/v1/default/banks/${encodeURIComponent(firstBank)}/sessions?limit=5`);
    if (s && Array.isArray(s.items)) sessions = { bank: firstBank, items: s.items };
  }
  return {
    health: await fetchJson('http://127.0.0.1:8888/health'),
    banks,
    version: await fetchJson('http://127.0.0.1:8888/version'),
    bankStats,
    sessions,
    uptime_s: hsSpawnedByUsAt ? Math.round((Date.now() - hsSpawnedByUsAt) / 1000) : null,
    log: services.readTail(path.join(services.HINDSIGHT_DIR, 'logs', 'server.log')),
  };
}
ipcMain.handle('svc:detail', (_e, which) => svcDetail(which));

ipcMain.handle('models:get', () => {
  const { configs, active } = activeModel();
  return { configs: services.orderedModels(configs, config.modelOrder), order: config.modelOrder, selected: config.modelSelected, activeId: active.id };
});
ipcMain.handle('models:set', (_e, patch) => {
  if (patch && Array.isArray(patch.order)) config.modelOrder = patch.order;
  if (patch && 'selected' in patch) config.modelSelected = String(patch.selected || '');
  saveConfig();
  return { ok: true };
});
// 侧边栏引擎状态用:只要 /metrics,轻量的 3 秒轮询
ipcMain.handle('svc:metrics', async () => {
  perf.metricsCalls++;
  try {
    const res = await fetch('http://127.0.0.1:8080/metrics', { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
    return { ok: true, data: await res.json() };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});

async function doStrataUpdateCheck() {
  if (strataUpdate.checking || strataUpdate.updating || strataUpdate.confirming) return { ok: false, reason: 'busy' };
  strataUpdate.checking = true; strataUpdate.checkError = '';
  try {
    const r = await services.runStrataUpdate(['update', '--check', '--output', 'json'], { env: updateProxyEnv(), timeoutMs: 90000 });
    const parsed = services.parseUpdateCheck(r.output);
    // 解析失败或结果里没有版本字段(strata 的错误 JSON 不长那样)都算失败;原始输出尾部带进面板,别只给泛泛的"无法解析"
    if (r.error || !parsed || (!parsed.shape_engines && !parsed.control)) {
      strataUpdate.check = null;
      const raw = String(r.output || '').trim().slice(-300);
      strataUpdate.checkError = r.error === 'timeout' ? '检查超时(90 秒)'
        : r.error ? r.error
          : !parsed ? (raw || '无法解析检查结果')
            : ('检查结果异常:' + raw);
      return { ok: false, error: strataUpdate.checkError };
    }
    strataUpdate.check = parsed; strataUpdate.checkTime = Date.now();
    return { ok: true, check: parsed };
  } finally { strataUpdate.checking = false; }
}
ipcMain.handle('strata:updateCheck', () => doStrataUpdateCheck());
ipcMain.handle('strata:updateRun', async () => {
  if (strataUpdate.updating || strataUpdate.checking || strataUpdate.confirming) return { ok: false, reason: 'busy' };
  // 异步对话框:同步版会冻结整个主进程(PTY 推送、轮询全停),弹窗看警告期间界面像死机
  strataUpdate.confirming = true;
  let r;
  try {
    r = await dialog.showMessageBox(win, {
      type: 'warning', title: '更新 Strata', buttons: ['更新', '取消'], defaultId: 1, cancelId: 1,
      message: '现在执行 Strata 更新?',
      detail: '更新会先停止 Strata(级联停 Hindsight),正在进行的对话会中断;更新完自动按原配置重启。',
    });
  } finally { strataUpdate.confirming = false; }
  if (r.response !== 0) return { ok: false, reason: 'canceled' };
  strataUpdate.updating = true; strataUpdate.output = ''; strataUpdate.result = null;
  // CLI-desk 是裸起 server.py 的(services.js launchArgs),Strata 档案系统不认这个实例:serving_now()
  // 只能经共享租约发现它并标 can_stop=False,--stop-model 无权代停(consent 直接 Busy/7)。
  // 所以面板自编排:先停 → --wait 120 兜底等租约释放(_model_check 里 wait 先于 consent)→ 更新 → 无论成败拉回。
  const snap0 = svcManager.snapshot();
  const wasUp = { strata: snap0.strata.state !== 'down', hindsight: snap0.hindsight.state !== 'down' };
  const note = line => { strataUpdate.output = (strataUpdate.output + line).slice(-20000); strataUpdate.stage = line.trim(); };
  // jsonl 模式逐行流式 JSON 事件(progress/models/waiting),末行是带 ok/exit_code 的结果 JSON;
  // json 模式全憋到最后,面板看不见进度。progress 两种形态:下载 done/total/percent,校验 done_bytes/total_bytes
  let buf = '', fin = null;
  const handleLine = raw => {
    const line = raw.trim();
    if (!line.startsWith('{')) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.event === 'progress') {
      const done = ev.done != null ? ev.done : ev.done_bytes;
      const total = ev.total != null ? ev.total : ev.total_bytes;
      strataUpdate.progress = {
        label: ev.label || ev.component || '', phase: ev.phase || '',
        done: done != null ? done : null, total: total != null ? total : null,
        percent: ev.percent != null ? ev.percent : (total ? (done / total) * 100 : null),
        bps: ev.bytes_per_second || 0,
      };
      strataUpdate.stage = (ev.phase === 'download' ? '下载 ' : ev.phase === 'verify' ? '校验 ' : '更新 ') + (strataUpdate.progress.label || '');
    } else if (ev.event === 'waiting') {
      strataUpdate.stage = '引擎仍在服务,等它停下…';
    } else if (ev.event === 'models' && ev.message) {
      strataUpdate.stage = ev.message;
    } else if (ev.ok !== undefined && !ev.event) {
      fin = ev;
    }
  };
  try {
    if (wasUp.strata) {
      note('[面板] 停止 Strata(级联停 Hindsight)...');
      await svcManager.stop('strata');
      note('[面板] 已停止,等引擎释放共享租约...');
      await new Promise(res => setTimeout(res, 3000));
    }
    const res = await services.runStrataUpdate(['update', '--yes', '--wait', '120', '--stop-model', '--start-again', '--output', 'jsonl'], {
      env: updateProxyEnv(), timeoutMs: 30 * 60000,
      onOutput: chunk => {
        strataUpdate.output = (strataUpdate.output + chunk).slice(-20000);
        buf += chunk;
        const parts = buf.split('\n');
        buf = parts.pop();
        parts.forEach(handleLine);
      },
    });
    if (buf.trim()) handleLine(buf);
    // 失败时把 Strata 的原始报错带进面板错误:渲染端只显示 result.error(renderer/app.js),不能只给退出码
    const tail = String(strataUpdate.output || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ').slice(-400);
    const failed = ((fin && fin.results) || []).filter(r => r && r.status === 'failed')
      .map(r => (r.component || r.shape || '?') + ': ' + String(r.error || '').replace(/\.$/, '')).join('; ');
    const okFinal = fin ? !!fin.ok : res.code === 0;
    let errMsg = '';
    if (!okFinal) {
      errMsg = res.error || (fin && fin.error && fin.error.message) || failed
        || ('更新失败(退出码 ' + (fin && fin.exit_code != null ? fin.exit_code : res.code) + ')' + (tail ? '; ' + tail : ''));
    }
    strataUpdate.result = { ok: okFinal, code: fin && fin.exit_code != null ? fin.exit_code : res.code, error: errMsg, time: Date.now() };
    strataUpdate.progress = null; strataUpdate.stage = '';
    return { ok: strataUpdate.result.ok, code: strataUpdate.result.code, error: strataUpdate.result.error };
  } finally {
    // 失败时旧引擎原封不动:照样拉回,别把服务留在 down
    try {
      if (wasUp.strata) {
        note('[面板] 更新结束,重启 Strata...\n');
        await svcManager.start('strata');
        if (wasUp.hindsight) await svcManager.start('hindsight');
      }
    } catch (e) { note('[面板] 重启失败: ' + String((e && e.message) || e) + '\n'); }
    strataUpdate.updating = false;
  }
});

// ---------- Clash(mihomo 命名管道 API) ----------
const clashApi = require('./clash-api').createClashApi();
ipcMain.handle('clash:api', (_e, method, p, body) => clashApi.request(method, p, body));
// 已启动时点击状态栏 → 重新拉起 Verge 单实例,把主窗口唤到前面
ipcMain.handle('clash:open', () => {
  try {
    const p = spawn(services.CLASH_EXE, [], { detached: true, stdio: 'ignore' });
    p.unref();
    return { ok: true };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});

// ---------- Clash 管理面板(verge 内嵌服务端点 + 本地状态) ----------
// verge 主实例启动内嵌 warp server 时写 singleton-instance.json(port+token);
// /commands/sysproxy 与 /commands/profile 是 fork 新增端点(旧构建回 404)。
const VERGE_DIR = path.join(process.env.APPDATA || os.homedir(), 'io.github.clash-verge-rev.clash-verge-rev');

function vergeInstance() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(VERGE_DIR, 'singleton-instance.json'), 'utf8'));
    return j && j.port && j.token ? j : null;
  } catch { return null; }
}

async function vergeCommand(queryPath) {
  const inst = vergeInstance();
  if (!inst) return { ok: false, error: 'verge 内嵌服务未就绪(Verge 在跑吗?)' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`http://127.0.0.1:${inst.port}${queryPath}`, {
      headers: { 'x-instance-token': inst.token },
      signal: ctrl.signal,
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally { clearTimeout(timer); }
}

// 系统代理真实状态以注册表为准(verge 之外手动改系统代理也能反映)
function registryProxyEnable() {
  try {
    const r = spawnSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'],
      { windowsHide: true, encoding: 'utf8', timeout: 4000 });
    const m = String((r && r.stdout) || '').match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
    return m ? m[1] !== '0' : null;
  } catch { return null; }
}

// 订阅列表:解析 profiles.yaml(verge 机器生成,格式稳定),只回 remote 类型(用户订阅);
// merge/script 等增强占位项 verge 会自动重建,不进列表
ipcMain.handle('clash:profiles', () => {
  try {
    const text = fs.readFileSync(path.join(VERGE_DIR, 'profiles.yaml'), 'utf8');
    let current = null, item = null;
    const items = [];
    for (const line of text.split(/\r?\n/)) {
      let m;
      if ((m = line.match(/^current:\s*(.+)$/))) { current = m[1].trim(); continue; }
      if (/^items:/.test(line)) continue;
      if ((m = line.match(/^- uid:\s*(.+)$/))) { item = { uid: m[1].trim(), type: '', name: '' }; items.push(item); continue; }
      if (item && (m = line.match(/^  (type|name):\s*(.+)$/))) { item[m[1]] = m[2].trim(); continue; }
      if (/^[^\s]/.test(line)) item = null; // 到了别的顶层键,停止收集
    }
    const subs = items.filter(it => it.type === 'remote')
      .map(it => ({ uid: it.uid, name: it.name && it.name !== 'null' ? it.name : it.uid }));
    return { ok: true, current, subs };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

// 面板状态:系统代理开关(注册表)+ fork 端点能力探测。
// 探测用无参 GET /commands/sysproxy:新构建有路由但缺参 → 400;旧构建无路由 → 404。无副作用。
ipcMain.handle('clash:panelState', async () => {
  const sysproxyEnable = registryProxyEnable();
  let capable = null; // null = 未知(verge 没跑或未就绪)
  const inst = vergeInstance();
  if (inst) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch(`http://127.0.0.1:${inst.port}/commands/sysproxy`, {
        headers: { 'x-instance-token': inst.token }, signal: ctrl.signal,
      });
      if (res.status === 400) capable = true;       // 路由存在,缺查询参数被拒
      else if (res.status === 404) capable = false; // 旧构建,无此路由
    } catch { /* 保持未知 */ } finally { clearTimeout(timer); }
  }
  return { ok: true, sysproxyEnable, capable };
});

ipcMain.handle('clash:sysproxy', (_e, on) => vergeCommand(`/commands/sysproxy?on=${on ? 'true' : 'false'}`));
ipcMain.handle('clash:profile', (_e, uid) => vergeCommand(`/commands/profile?uid=${encodeURIComponent(String(uid || ''))}`));

// 订阅更新:fork 新增端点,复用 verge 官方更新逻辑(下载+校验+应用);旧构建回 404
ipcMain.handle('clash:updateProfile', (_e, uid) => vergeCommand(`/commands/update?uid=${encodeURIComponent(String(uid || ''))}`));

// ---------- 会话列表 ----------
function buildState() {
  const sessions = scanner.scan().map(s => ({ ...s, key: scanner.normCwd(s.cwd) }));
  return {
    sessions,
    extraProjects: config.extraProjects.map(p => ({ cwd: p, key: scanner.normCwd(p) })),
    config,
    claudePath: CLAUDE,
    home: os.homedir(),
    userName: (() => { try { return os.userInfo().username; } catch { return ''; } })(),
    dark: isDark(),
    platform: process.platform,
    previewExts: PREVIEW_EXTS,
  };
}
ipcMain.handle('sessions:get', () => buildState());

let watchTimer = null;
function startWatch() {
  try {
    fs.watch(scanner.PROJECTS_DIR, { recursive: true }, (_ev, file) => {
      if (file && !String(file).endsWith('.jsonl')) return;
      clearTimeout(watchTimer);
      watchTimer = setTimeout(() => send('sessions:update', buildState()), 1200);
    });
  } catch (e) {
    // 目录不存在等情况：退化为定时刷新
    setInterval(() => send('sessions:update', buildState()), 10000);
  }
}

// ---------- 额度 ----------
// Claude Code 会把 rate_limits（5 小时 / 7 天的已用百分比和重置时间）传给状态栏程序。
// claude-hud 状态栏插件支持把它写成一个 JSON 快照（display.externalUsageWritePath），
// 这里只读那个文件，不碰登录凭据。
const HUD_DIR = path.join(os.homedir(), '.claude', 'plugins', 'claude-hud');
const HUD_CONFIG = path.join(HUD_DIR, 'config.json');
const DEFAULT_USAGE_PATH = '~/.claude/plugins/claude-hud/usage-snapshot.json';
const expandHome = p => p.replace(/^~(?=$|[\\/])/, os.homedir());
function hudUsagePath() {
  if (!fs.existsSync(HUD_DIR)) return null;
  try {
    const c = JSON.parse(fs.readFileSync(HUD_CONFIG, 'utf8'));
    const p = c && c.display && c.display.externalUsageWritePath;
    return p ? path.normalize(expandHome(String(p).trim())) : '';
  } catch { return ''; }
}
function usageWindow(w) {
  if (!w) return null;
  const pct = typeof w.used_percentage === 'number' && isFinite(w.used_percentage) ? Math.max(0, Math.min(100, w.used_percentage)) : null;
  const resetsAt = w.resets_at ? (Date.parse(w.resets_at) || null) : null;
  return pct === null && !resetsAt ? null : { pct, resetsAt };
}
function readUsage() {
  const p = hudUsagePath();
  if (p === null) return { status: 'no-hud' };
  if (!p) return { status: 'not-configured' };
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { status: 'ok', updatedAt: Date.parse(j.updated_at) || null, fiveHour: usageWindow(j.five_hour), sevenDay: usageWindow(j.seven_day) };
  } catch { return { status: 'waiting' }; }
}
let usageWatcher = null, usageTimer = null;
function watchUsage() {
  if (usageWatcher) { try { usageWatcher.close(); } catch { } usageWatcher = null; }
  const p = hudUsagePath();
  if (!p) return;
  try {
    usageWatcher = fs.watch(path.dirname(p), (_ev, file) => {
      if (file && path.basename(String(file)) !== path.basename(p)) return;
      clearTimeout(usageTimer);
      usageTimer = setTimeout(() => send('usage:update', readUsage()), 300);
    });
  } catch { }
}
ipcMain.handle('usage:get', () => readUsage());
ipcMain.handle('usage:enable', () => {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(HUD_CONFIG, 'utf8')) || {}; } catch { }
  c.display = { ...(c.display || {}), externalUsageWritePath: DEFAULT_USAGE_PATH };
  fs.mkdirSync(HUD_DIR, { recursive: true });
  fs.writeFileSync(HUD_CONFIG, JSON.stringify(c, null, 2) + '\n');
  watchUsage();
  return readUsage();
});

// ---------- 文件预览 ----------
// 终端里提到的文件可以在右侧面板预览：图片 / PDF 走 ccsfile:// 协议，Markdown / 代码读成文本
const PREVIEW_EXTS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'tif', 'tiff'],
  pdf: ['pdf'],
  markdown: ['md', 'markdown', 'mdx'],
  code: [
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'json', 'jsonc', 'json5', 'css', 'scss', 'sass', 'less',
    'html', 'htm', 'xml', 'vue', 'svelte', 'py', 'pyw', 'pyi', 'rb', 'php', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle',
    'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'cs', 'fs', 'swift', 'm', 'mm', 'lua', 'r', 'dart', 'jl',
    'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'sql', 'graphql', 'gql', 'yml', 'yaml', 'toml', 'ini', 'cfg',
    'conf', 'properties', 'cmake', 'mk', 'proto', 'txt', 'log', 'csv', 'tsv', 'diff', 'patch', 'tex', 'bib', 'rst',
    'adoc', 'v', 'sv', 'vhd', 'vhdl', 'asm', 's', 'ino', 'nix', 'tf', 'hcl', 'zig', 'ex', 'exs', 'erl', 'hs', 'ml', 'clj',
  ],
};
const EXT_KIND = {};
for (const [kind, list] of Object.entries(PREVIEW_EXTS)) for (const e of list) EXT_KIND[e] = kind;
const kindOf = p => EXT_KIND[path.extname(String(p)).slice(1).toLowerCase()] || null;

// ccsfile://f/?p=<绝对路径>：只放行图片和 PDF
protocol.registerSchemesAsPrivileged([{ scheme: 'ccsfile', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
function registerFileProtocol() {
  protocol.handle('ccsfile', req => {
    try {
      const p = new URL(req.url).searchParams.get('p') || '';
      const k = kindOf(p);
      if (!path.isAbsolute(p) || (k !== 'image' && k !== 'pdf')) return new Response('not allowed', { status: 403 });
      return net.fetch(pathToFileURL(p).toString());
    } catch { return new Response('bad request', { status: 400 }); }
  });
}

// 把终端里看到的文件名解析成真实文件：绝对路径直接检查；相对名字按候选目录依次找
ipcMain.handle('file:resolve', (_e, { name, dirs }) => {
  const tryPath = p => {
    try {
      const kind = kindOf(p);
      if (!kind) return null;
      const st = fs.statSync(p);
      return st.isFile() ? { path: p, kind, size: st.size, mtime: st.mtimeMs } : null;
    } catch { return null; }
  };
  if (!name || typeof name !== 'string') return null;
  if (path.isAbsolute(name)) return tryPath(path.normalize(name));
  const valid = (dirs || []).filter(d => typeof d === 'string' && path.isAbsolute(d));
  for (const d of valid) {
    const r = tryPath(path.resolve(d, name));
    if (r) return r;
  }
  // 只有文件名（不带目录）时，在前两个候选目录（会话目录 + 最近提到的目录）的子文件夹里找
  if (!/[\\/]/.test(name) && kindOf(name)) {
    const roots = [valid[valid.length - 1], valid[0]].filter((d, i, a) => d && a.indexOf(d) === i);
    for (const root of roots) {
      const found = findBelow(root, name);
      if (found) return tryPath(found);
    }
  }
  return null;
});

// 广度优先往下找同名文件：最多 4 层、2000 个目录、150ms，跳过依赖和构建产物目录
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt', '.cache', '__pycache__', '.venv', 'venv', 'env', 'target', '.idea', '.vscode', 'bower_components', '.gradle', 'obj', 'bin']);
function findBelow(root, name) {
  const want = name.toLowerCase();
  const deadline = Date.now() + 150;
  let queue = [{ dir: root, depth: 0 }], seenDirs = 0;
  while (queue.length && Date.now() < deadline && seenDirs < 2000) {
    const next = [];
    for (const { dir, depth } of queue) {
      if (Date.now() >= deadline || seenDirs >= 2000) break;
      seenDirs++;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && e.name.toLowerCase() === want && depth > 0) return path.join(dir, e.name);
        if (e.isDirectory() && depth < 4 && !SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.')) next.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
    queue = next;
  }
  return null;
}

// 读文本文件：最多 3MB；含 NUL 字节当作二进制；不是合法 UTF-8 时按 GB18030（兼容 GBK）解码
ipcMain.handle('file:read', (_e, p) => {
  const kind = kindOf(p);
  if (typeof p !== 'string' || !path.isAbsolute(p) || (kind !== 'markdown' && kind !== 'code')) return { ok: false, error: '不支持预览这种文件' };
  const MAX = 3 * 1024 * 1024;
  let fd;
  try {
    const st = fs.statSync(p);
    const len = Math.min(st.size, MAX);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(p, 'r');
    fs.readSync(fd, buf, 0, len, 0);
    if (buf.subarray(0, 8000).includes(0)) return { ok: false, binary: true, error: '这是二进制文件，没法当文本显示' };
    let text, encoding = 'UTF-8';
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch {
      // 截断处可能切断了一个 UTF-8 字符，先宽松解码看看乱码比例
      const loose = new TextDecoder('utf-8').decode(buf);
      const bad = (loose.match(/\uFFFD/g) || []).length;
      if (bad <= 2) text = loose;
      else { text = new TextDecoder('gb18030').decode(buf); encoding = 'GB18030'; }
    }
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { ok: true, text, size: st.size, mtime: st.mtimeMs, truncated: st.size > MAX, encoding };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { }
  }
});

// 监听当前预览的文件（claude 改了文件就自动刷新）；监听所在目录，兼容"写临时文件再改名"的保存方式
let fileWatcher = null, fileWatchTimer = null;
ipcMain.handle('file:watch', (_e, p) => {
  if (fileWatcher) { try { fileWatcher.close(); } catch { } fileWatcher = null; }
  if (typeof p !== 'string' || !path.isAbsolute(p)) return;
  const base = path.basename(p).toLowerCase();
  try {
    fileWatcher = fs.watch(path.dirname(p), (_ev, file) => {
      if (file && path.basename(String(file)).toLowerCase() !== base) return;
      clearTimeout(fileWatchTimer);
      fileWatchTimer = setTimeout(() => {
        let st = null;
        try { st = fs.statSync(p); } catch { }
        send('file:changed', { path: p, exists: !!st, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
      }, 250);
    });
  } catch { }
});
ipcMain.handle('shell:showItem', (_e, p) => { if (typeof p === 'string' && path.isAbsolute(p)) shell.showItemInFolder(p); });
// 打开网页：quicklook → 速览窗（渲染进程内嵌 view），system → 系统默认浏览器
function openUrl(url, target) {
  url = String(url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false };
  target = target || config.linkTarget || 'quicklook';
  // 速览窗由渲染进程负责（比如页面里 window.open 出来的链接）
  if (target === 'quicklook' && process.platform === 'win32') { send('ql:openUrl', url); return { ok: true, via: 'quicklook' }; }
  shell.openExternal(url);
  return { ok: true, via: 'system' };
}
ipcMain.handle('shell:openExternal', (_e, url, target) => openUrl(url, target || 'system'));

// 速览窗诊断日志：排查桥/view 问题用，渲染进程经 ql:diag 共用这一个文件
const QL_DIAG = 'E:\\Workstation\\99-temp\\ql-diag.log';
function qlDiag(msg) {
  try {
    const st = fs.existsSync(QL_DIAG) ? fs.statSync(QL_DIAG) : null;
    if (st && st.size > 1048576) fs.renameSync(QL_DIAG, QL_DIAG + '.1');
    fs.appendFileSync(QL_DIAG, '[' + new Date().toISOString().slice(11, 23) + '] ' + msg + '\n');
  } catch { }
}
ipcMain.on('ql:diag', (_e, msg) => qlDiag('[R] ' + msg));

// ---------- 速览窗内嵌 view（WebContentsView）----------
const { createQlViews } = require('./ql-views');
const { slotToViewBounds } = require('./ql-geometry');
const { createAnimDriver } = require('./ql-anim');
let qlViews = null;
let qlAnimDriver = null;
function ensureQlAnimDriver() {
  if (!qlAnimDriver) {
    const q = ensureQlViews();
    if (!q) return null;
    qlAnimDriver = createAnimDriver({ setBounds: (tabId, rect) => q.setBounds(tabId, rect) });
  }
  return qlAnimDriver;
}
// 渲染进程事件统一出口（ql:event 通道）：Task 6 桥命令面也经它发 agent-tab/tab-removed/tab-hidden/ctl-state
function qlEmit(ev) { try { if (win) win.webContents.send('ql:event', ev); } catch { } }
function ensureQlViews() {
  if (!qlViews && win) qlViews = createQlViews({ win, emit: ev => {
    qlEmit(ev);
    // 计划② Task 4：导航即作废 refMap（旧 ref 不得误操作，Review Focus 4）；渲染进程gone 作废+分离 debugger
    if (qlSnap && ev.type === 'view-nav') qlSnap.invalidate(ev.tabId);
    // Task 6 钩子：view 销毁（崩溃等）同步控制状态机——任务标记 closed
    if (qlSnap && ev.type === 'view-gone') { qlSnap.invalidate(ev.tabId); if (qlCdp) qlCdp.detach(ev.tabId); ensureQlControl().viewGone(ev.tabId); }
  } });
  return qlViews;
}

// ---------- 接管桥 CDP 栈（计划② Task 4；命令面 Task 6 消费 qlSnap/qlOps）----------
const { createQlCdp } = require('./ql-cdp');
const { createQlSnapshot } = require('./ql-snapshot');
const { createQlOps } = require('./ql-ops');
let qlCdp = null;
let qlSnap = null;
let qlOps = null;
function ensureQlOpsStack() {
  if (qlCdp) return qlCdp;
  const getWc = tabId => { const v = qlViews && qlViews._views.get(tabId); return v ? v.webContents : null; };
  qlCdp = createQlCdp({ getWebContents: getWc });
  qlSnap = createQlSnapshot({ getWebContents: getWc, cdp: qlCdp });
  qlOps = createQlOps({ cdp: qlCdp, getRefs: tabId => qlSnap.refMap(tabId), invalidateRefs: tabId => qlSnap.invalidate(tabId) });
  return qlCdp;
}

// ---------- 接管桥控制面（计划② Task 5：遮罩/底部条 ctl IPC；Task 6 扩全命令面）----------
const { createQlControl } = require('./ql-control');
let qlControl = null;
function ensureQlControl() { if (!qlControl) qlControl = createQlControl(); return qlControl; }

// event.sender（view 的 webContents）反查 tabId
function qlTabIdOfSender(sender) {
  if (!qlViews) return null;
  for (const [tabId, v] of qlViews._views) if (v.webContents === sender) return tabId;
  return null;
}
function qlCtlStateFor(tabId) {
  const v = qlViews && qlViews._views.get(tabId);
  const st = ensureQlControl().ctlStatus(tabId, v ? v.webContents.getURL() : undefined);
  if (!st) return { show: false };
  // show=控制面存活：finished/closed 任务的保留页不推死控件（审查 I2）；user_control 期间条仍在（可归还）
  const alive = st.state === 'ready' || st.state === 'user_control';
  return { show: alive, ownership: st.ownership, taskName: st.taskName, origin: st.origin, pageTitle: v ? v.webContents.getTitle() : '' };
}
// 焦点探测（Task 5，ql-ctl-smoke 实测 Electron 45）：wc.blur/view.setFocusable/wc.setFocusable
// 均 undefined，仅 wc.focus 存在 → 无 setFocusable 可用，维持"不主动 focus + 遮罩拦输入 +
// 页面加载后 wc 不获焦"现状（ql-views.open 本就不调 focus()）；接管时 wc.focus() 焦点进页面、
// 归还时 win.webContents.focus() 焦点回终端（见 ql-ctl-action）。探测结果已记 ledger。
function syncQlFocus(tabId, ownership) {
  const v = qlViews && qlViews._views.get(tabId);
  if (v && typeof v.setFocusable === 'function') v.setFocusable(ownership === 'user'); // E45 探测为 undefined，防御保留
}
// ownership 变化双路推送（Task 6）：view 的 preload（遮罩/条）+ 渲染进程 ql:event（标签视觉）。
// view 已销毁时只走渲染进程路（标签清理/转用户态）。takeOver/handBack/首触翻转/finish 释放都经这里。
function pushQlCtlState(tabId) {
  const v = qlViews && qlViews._views.get(tabId);
  const state = qlCtlStateFor(tabId);
  if (v) {
    syncQlFocus(tabId, state.ownership);
    try { v.webContents.send('ql-ctl-state', state); } catch { }
  }
  qlEmit({ type: 'ctl-state', tabId, ownership: state.ownership, taskName: state.taskName, show: state.show, origin: state.origin });
}

ipcMain.on('ql-ctl-hello', e => {
  const tabId = qlTabIdOfSender(e.sender);
  if (tabId == null) return;
  const state = qlCtlStateFor(tabId);
  syncQlFocus(tabId, state.ownership);
  try { e.sender.send('ql-ctl-state', state); } catch { }
});

ipcMain.on('ql-ctl-action', (e, payload) => {
  const tabId = qlTabIdOfSender(e.sender);
  if (tabId == null) return;
  const action = payload && payload.action;
  const ctl = ensureQlControl();
  if (action === 'takeOver') {
    ctl.takeOver(tabId);
    pushQlCtlState(tabId);
    const v = qlViews._views.get(tabId);
    if (v) { try { v.webContents.focus(); } catch { } } // 接管：焦点进页面（用户直接操作）
  } else if (action === 'handBack') {
    ctl.handBack(tabId);
    pushQlCtlState(tabId);
    if (win) { try { win.webContents.focus(); } catch { } } // 归还：焦点回终端
  } else if (action === 'stopTask') {
    // 停止任务 = 彻底取消任务（用户验收定稿：接管/归还保留；更早的 Ctrl+C 路径已废——它会清用户输入窗）。
    // 二次确认在底条自绘确认条完成（preload，尺寸可控；原生 dialog 尺寸不可控且同步版返回数字、
    // 主进程解构 {response} 曾致确认无效）——到达这里的 stopTask 已是用户确认过的。
    // finishTask(无 keep)：agent 页销毁、用户页释放（挂接页交还用户）；之后 agent 命令得
    // "任务已结束"。效应处理与 ql-bridge-cmds applyEffects 同形（finish 已验证路径），
    // 并补齐 ql:view-close 的 cdp/snap 清理（幂等）。
    const st = ctl.ctlStatus(tabId);
    if (st && st.taskId) {
      const r = ctl.finishTask(st.taskId, []);
      if (r.ok) {
        for (const e of r.effects) {
          if (e.kind === 'closeView') {
            const q = ensureQlViews(); if (q) q.close(e.tabId);
            if (qlCdp) qlCdp.detach(e.tabId);
            if (qlSnap) qlSnap.invalidate(e.tabId);
            ctl.viewGone(e.tabId); // 清控制条目：task.status/tab.list 不留幽灵页（审查 I2）
            qlVisible.delete(e.tabId);
            qlZoomLevels.delete(e.tabId);
            qlEmit({ type: 'tab-removed', tabId: e.tabId });
          } else if (e.kind === 'releasePage') {
            pushQlCtlState(e.tabId);
          }
        }
        pushQlCtlState(tabId); // 点击来源页：任务已结束 → 遮罩/底条拆除（show:false）
      }
    }
  }
});

// ---------- 速览接管桥（命名管道服务器，计划②）----------
const { createQlBridgeServer } = require('./ql-bridge');
const { createQlBridgeCmds } = require('./ql-bridge-cmds');
let qlBridge = null;
let qlCmds = null;
// 可见 tab 集合（tab.list/task.status 的 visible 字段）：ql:view-show 维护——
// agent-tab 创建=false、标签点击显示=true、隐藏/关闭=true 移除
const qlVisible = new Set();
function ensureQlBridge() {
  if (qlBridge) return qlBridge;
  qlCmds = createQlBridgeCmds({
    getCtl: () => ensureQlControl(),
    getViews: () => ensureQlViews(), // 惰性：CLI 打过来时 win 必已就绪；win 未就绪 → null → tab.open 报"速览 view 不可用"
    getSnap: () => qlSnap,
    getOps: () => qlOps,
    emit: qlEmit,
    pushCtl: pushQlCtlState,
    visible: qlVisible,
  });
  qlBridge = createQlBridgeServer({
    pipeName: 'cli-desk-ql-bridge',
    log: m => qlDiag('[bridge] ' + m),
    // Task 6：分发逻辑在 ql-bridge-cmds（main 与 smoke 共用同一份代码）
    handler: (req, respond) => { qlCmds.dispatch(req).then(respond, e => respond({ ok: false, error: String((e && e.message) || e) })); },
  });
  qlBridge.start();
  return qlBridge;
}
ipcMain.handle('ql:view-open', (_e, { tabId, url, fromTabId }) => {
  // 白名单（防御深度）：内嵌 view 只放行 http/https；file://、javascript:、about: 等一律拒绝
  if (!/^https?:\/\//i.test(String(url || ''))) return;
  const q = ensureQlViews(); if (q) q.open(tabId, url);
  // 继承（用户验收反馈：agent 页里 target=_blank/window.open 开的新标签曾沦为普通页）：
  // 来源页是存活任务页 → 新页入同一任务、继承来源页 origin（agent 页→agent 页，挂接页→挂接页）；
  // 来源页不在任务/任务已结束 → 不注册，保持普通标签零副作用。注册成功推 ctl-state → 标签得 agent 样式+遮罩。
  if (fromTabId) {
    const ctl = ensureQlControl();
    if (ctl.inheritPage(String(fromTabId), String(tabId)).ok) pushQlCtlState(String(tabId));
  }
});
ipcMain.on('ql:view-bounds', (_e, { tabId, rect }) => {
  const q = ensureQlViews();
  if (!q) return;
  q.setBounds(tabId, rect);
  const v = q._views.get(tabId); // 诊断：拖宽错位排查——收到的 rect 与实际生效的 bounds 对照
  qlDiag('[bounds-applied] tab=' + tabId + ' sent=' + JSON.stringify(rect) + ' actual=' + JSON.stringify(v ? v.getBounds() : null));
});
ipcMain.on('ql:view-show', (_e, { tabId, visible }) => { const q = ensureQlViews(); if (q) q.setVisible(tabId, visible); if (visible) qlVisible.add(tabId); else qlVisible.delete(tabId); });
ipcMain.on('ql:view-nav', (_e, { tabId, n }) => { const q = ensureQlViews(); if (q) q.nav(tabId, n); });
// ---------- 速览网页:缩放 / 翻译成中文(用户需求 2026-12-25)----------
// 缩放:factor=1.2^level(E45 实测,level 0.5≈+9.5%,步长 ±0.5≈±10%);Chromium 按站点记忆缩放,
// 导航后须重放本页设定(did-navigate 重放,每 tab 只挂一次)。范围 [-3,5] ≈ 58%~249%。
const qlZoomLevels = new Map(); // tabId -> level
const QL_ZOOM_MIN = -3, QL_ZOOM_MAX = 5, QL_ZOOM_STEP = 0.5;
ipcMain.handle('ql:view-zoom', (_e, { tabId, action }) => {
  const q = ensureQlViews(); if (!q) return { ok: false };
  const v = q._views.get(tabId); if (!v) return { ok: false };
  const wc = v.webContents;
  let cur; try { cur = qlZoomLevels.has(tabId) ? qlZoomLevels.get(tabId) : wc.getZoomLevel(); } catch { cur = 0; }
  let next = action === 'in' ? cur + QL_ZOOM_STEP : action === 'out' ? cur - QL_ZOOM_STEP : 0;
  next = Math.round(Math.min(QL_ZOOM_MAX, Math.max(QL_ZOOM_MIN, next)) * 100) / 100;
  try { wc.setZoomLevel(next); } catch { return { ok: false }; }
  qlZoomLevels.set(tabId, next);
  if (!wc.__qlZoomRehook) {
    wc.__qlZoomRehook = true;
    wc.on('did-navigate', () => {
      if (!qlZoomLevels.has(tabId)) return;
      try { wc.setZoomLevel(qlZoomLevels.get(tabId)); } catch { }
    });
  }
  return { ok: true, level: next, pct: Math.round(Math.pow(1.2, next) * 100) };
});
// 翻译成中文(2026-12-25 二次改版:谷歌 widget → Strata 本地模型;2026-12-26 三次改版:
// 用户嫌 Strata 慢要求换 Bing → 实测 Bing 免密钥端点 205/旧端点已死/Google 被风控 →
// 用户定"换其他免费源" → MyMemory 免密钥主源(逐条 GET、并发 4、显式语言对+启发式源语言检测),
// 配额/网络失败自动回退 Strata):
// 提取页面文本节点 → 分批翻译 → 逐批写回 DOM(渐进生效)。恢复原文 = 重载(DOM 替换无残留)。
// 实测数据在 99-temp 探针(已删):单批 1604 字符 6.3s/630out、3 并发总耗时=串行和 → 并发 2 即可。
const QL_EXTRACT_JS = `(function(){
  if (!document.body) return JSON.stringify({ gen: 0, texts: [] });
  var SKIP = { SCRIPT:1, STYLE:1, NOSCRIPT:1, TEMPLATE:1, TEXTAREA:1, SELECT:1, OPTION:1, IFRAME:1, OBJECT:1, VIDEO:1, AUDIO:1, CANVAS:1 };
  var nodes = [], texts = [];
  var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  var n;
  while ((n = w.nextNode())) {
    var p = n.parentElement;
    if (!p || SKIP[p.tagName]) continue;
    if (p.closest && p.closest('.notranslate,[translate="no"],#ql-bridge-bar,#ql-bridge-toast')) continue;
    var t = (n.nodeValue || '').trim();
    if (!t) continue;
    if (t.length < 2 && !/[A-Za-z]/.test(t)) continue;
    var cjk = (t.match(/[\\u4e00-\\u9fff]/g) || []).length;
    if (cjk / t.length > 0.4) continue;
    nodes.push(n); texts.push(t);
  }
  window.__qltNodes = nodes;
  window.__qltGen = (window.__qltGen || 0) + 1;
  return JSON.stringify({ gen: window.__qltGen, texts: texts });
})()`;
// gen 校验:提取到写回期间页面被翻译过/导航过 → 节点引用失效,跳过防错位
const qlApplyJs = (map, gen) => `(function(){
  if (window.__qltGen !== ${gen}) return 'stale';
  var map = ${JSON.stringify(map)};
  var nodes = window.__qltNodes || [];
  var n = 0;
  for (var k in map) {
    var node = nodes[+k];
    if (!node || !node.isConnected) continue;
    var raw = node.nodeValue || '';
    var lead = (raw.match(/^\\s*/) || [''])[0];
    var trail = (raw.match(/\\s*$/) || [''])[0];
    node.nodeValue = lead + map[k] + trail;
    n++;
  }
  return String(n);
})()`;
function qlChunkTexts(texts) { // [{gi,text}] 分批:≤60 节点且 ≤1600 字符(实测单批 ~6s,渐进粒度合适)
  const chunks = [];
  let cur = [], len = 0;
  for (let gi = 0; gi < texts.length; gi++) {
    if (cur.length && (cur.length >= 60 || len + texts[gi].length > 1600)) { chunks.push(cur); cur = []; len = 0; }
    cur.push({ gi, text: texts[gi] });
    len += texts[gi].length;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}
async function qlStrataModel() { // 模型 id 现取(/v1/models),失败回退当前装机配置名
  try {
    const r = await fetch(`http://127.0.0.1:${services.SERVICES.strata.port}/v1/models`, { headers: { 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    const id = j && j.data && j.data[0] && j.data[0].id;
    if (id) return id;
  } catch { }
  return 'qwen4-35b-a3b-ud-q4_k_xl';
}
async function qlStrataTranslate(model, arr) {
  const r = await fetch(`http://127.0.0.1:${services.SERVICES.strata.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'strata', 'anthropic-version': '2023-06-01' },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model,
      max_tokens: Math.min(6000, arr.join('').length * 2 + 300),
      messages: [{
        role: 'user',
        content: 'Translate each string of this JSON array to Simplified Chinese. Keep numbers, URLs, code, and brand names as-is. Output ONLY a valid JSON array with exactly ' + arr.length + ' elements. No markdown fences, no explanation.\n' + JSON.stringify(arr),
      }],
    }),
  });
  if (!r.ok) throw new Error('Strata HTTP ' + r.status);
  const j = await r.json();
  let out = (j.content || []).map(c => c.text || '').join('').trim();
  out = out.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const parsed = JSON.parse(out);
  if (!Array.isArray(parsed) || parsed.length !== arr.length) throw new Error('批次对齐失败');
  return parsed.map(String);
}
// MyMemory 免密钥源(2026-12-26 用户要求换源:Bing 免密钥端点实测 205/已死,Google 被风控,
// 最终实测 MyMemory 可用且质量过关):单条 GET、显式语言对;匿名配额有限,配额/网络失败回退 Strata
const QL_MM_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
async function qlMyMemoryOne(text, src) {
  const u = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(src)}|zh-CN`;
  const r = await fetch(u, { headers: { 'user-agent': QL_MM_UA }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('MyMemory HTTP ' + r.status);
  const j = await r.json();
  if (j.quotaFinished) throw new Error('MyMemory 配额用完');
  const t = j && j.responseData && j.responseData.translatedText;
  if (!t) throw new Error('MyMemory 空响应');
  return String(t);
}
function qlDetectLang(texts) { // 提取阶段已滤掉大部分中文节点;这里判残余源语言(MyMemory 要显式语言对)
  const s = texts.join(' ').slice(0, 3000);
  const n = re => (s.match(re) || []).length;
  const kana = n(/[\u3040-\u30ff]/g), hangul = n(/[\uac00-\ud7af]/g), cyr = n(/[\u0400-\u04ff]/g), cjk = n(/[\u4e00-\u9fff]/g);
  if (kana >= 5 && kana * 5 > cjk) return 'ja';
  if (hangul >= 5) return 'ko';
  if (cyr > 20) return 'ru';
  return 'en'; // 拉丁系默认 en;误判时质量下降但仍出译文,失败走 Strata 回退
}
const qlTranslating = new Set(); // 同页翻译去重:进行中拒重复发起(双管道并发会错位写回)
const qlTransGen = new Map(); // tabId→翻译代际:中断/恢复时加代,旧循环下一批检查即退出(用户验收:翻译可中断)
ipcMain.handle('ql:view-translate', async (_e, { tabId, to, abort }) => {
  const q = ensureQlViews(); if (!q) return { ok: false, error: 'view 不可用' };
  const v = q._views.get(tabId); if (!v) return { ok: false, error: 'view 不可用' };
  const wc = v.webContents;
  const bumpGen = () => { const g = (qlTransGen.get(tabId) || 0) + 1; qlTransGen.set(tabId, g); return g; };
  if (abort) { bumpGen(); qlTranslating.delete(tabId); return { ok: true, aborted: true }; } // 中断:代际作废在飞循环
  if (!to) { // 恢复原文:先作废在飞翻译再重载清注入
    if (qlTranslating.has(tabId)) bumpGen();
    if (wc.isDestroyed() || wc.isCrashed()) return { ok: false, error: '页面已失效，请关掉标签重开' };
    try { wc.reload(); } catch (e) { return { ok: false, error: '重载失败:' + String((e && e.message) || e) }; }
    return { ok: true };
  }
  if (qlTranslating.has(tabId)) return { ok: false, error: '正在翻译中,再点「译」可中断' };
  qlTranslating.add(tabId);
  const myGen = bumpGen();
  try {
    const ex = JSON.parse((await wc.executeJavaScript(QL_EXTRACT_JS)) || '{}');
    const texts = Array.isArray(ex.texts) ? ex.texts : [];
    if (!texts.length) return { ok: true, count: 0 };
    const chunks = qlChunkTexts(texts);
    const src = qlDetectLang(texts);
    if (src === 'zh-CN') return { ok: true, count: 0 };
    let applied = 0, failed = 0, aborted = false, usedStrata = false;
    const applyChunk = async (ch, map) => { // 写回 DOM;中断返回 false
      if (qlTransGen.get(tabId) !== myGen) return false;
      try {
        const n = parseInt(await wc.executeJavaScript(qlApplyJs(map, ex.gen)), 10);
        applied += Number.isFinite(n) ? n : 0;
      } catch { }
      return true;
    };
    // 主源 MyMemory:逐条 GET、批内并发 4(免密钥、快);配额/网络/空响应失败回退 Strata
    let mmErr = null;
    outer: for (let i = 0; i < chunks.length; i += 2) {
      if (qlTransGen.get(tabId) !== myGen) { aborted = true; break; }
      const ch = chunks[i].concat(chunks[i + 1] || []);
      const map = {};
      try {
        for (let b = 0; b < ch.length; b += 4) {
          if (qlTransGen.get(tabId) !== myGen) { aborted = true; break outer; }
          await Promise.all(ch.slice(b, b + 4).map(async x => { map[x.gi] = await qlMyMemoryOne(x.text, src); }));
        }
      } catch (e) { mmErr = e; break; }
      if (!(await applyChunk(ch, map))) { aborted = true; break; }
    }
    if (!mmErr && !aborted && applied) return { ok: true, count: applied, source: 'mymemory' };
    if (!aborted) { // 回退 Strata(本地模型,慢但始终可用)
      usedStrata = true;
      const model = await qlStrataModel();
      const runChunk = async ch => {
        let arr = null;
        for (let attempt = 0; attempt < 2 && !arr; attempt++) {
          try { arr = await qlStrataTranslate(model, ch.map(x => x.text)); } catch { }
        }
        if (!arr) { failed += ch.length; return; }
        const map = {};
        ch.forEach((x, k) => { map[x.gi] = arr[k]; }); // 全局节点序号 → 译文(按批内位置对齐)
        await applyChunk(ch, map);
      };
      for (let i = 0; i < chunks.length; i += 2) { // 服务端串行,并发 2 只是排队重叠
        if (qlTransGen.get(tabId) !== myGen) { aborted = true; break; } // 已中断:停止后续批次
        await Promise.all(chunks.slice(i, i + 2).map(runChunk));
      }
    }
    if (aborted) return { ok: true, aborted: true, count: applied };
    if (!applied) return { ok: false, error: (mmErr ? `MyMemory 不可用(${(mmErr && mmErr.message) || mmErr});` : '') + (failed ? 'Strata 也未响应(可在面板启动 Strata 后重试)' : '没有可翻译的内容') };
    return { ok: true, count: applied, failed, source: usedStrata ? 'strata' : 'mymemory' };
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/destroyed|closed|crashed|detached/i.test(msg)) return { ok: false, error: '页面已变化,请重新点「译」' };
    return { ok: false, error: msg };
  } finally { qlTranslating.delete(tabId); }
});
// 彻底关闭 view 标签：渲染进程对 agent 页也走这条（主进程按控制面有无 entry 分支——
// 有 entry = agent 页：同步 closeTaskPage（任务 closed/finished）；用户页无 entry，零副作用）。
// 计划② Task 6 Ruling：不新开 ql:ctlPageClose 通道，复用 ql:view-close，免动 preload（brief Files 未列 preload）。
ipcMain.handle('ql:view-close', (_e, { tabId }) => {
  const q = ensureQlViews(); if (q) q.close(tabId); if (qlCdp) qlCdp.detach(tabId);
  if (qlSnap) qlSnap.invalidate(tabId);
  qlVisible.delete(tabId);
  qlZoomLevels.delete(tabId);
  const ctl = ensureQlControl();
  const st = ctl.ctlStatus(tabId);
  if (st && st.taskId) { // taskId 反查，免重名歧义（审查 I6）
    const r = ctl.closeTaskPage(st.taskId, tabId);
    if (r.ok) pushQlCtlState(tabId); // releasePage 效应：遮罩/条消失 + 标签转用户态
  }
});
// 右键「交给 agent」（用户验收③）：用户网页页挂到最近存活任务（control.handoverUserPage）。
// 成功推 ctl-state → 渲染进程置 inTask+agent 样式；页面遮罩/底条与焦点随 pushQlCtlState 同步。
ipcMain.handle('ql:tab-handover', (_e, { tabId, name }) => {
  const r = ensureQlControl().handoverUserPage(tabId, name); // 无存活任务时按 name 自动建任务（用户验收③反馈）
  if (r.ok) pushQlCtlState(tabId);
  return r;
});
// 右键「取消接管」（用户验收反馈②）：挂接页从任务脱离、交还普通标签页；其余页在则任务续存，页尽 finished
ipcMain.handle('ql:tab-unhandover', (_e, { tabId }) => {
  const r = ensureQlControl().unhandoverPage(tabId);
  if (r.ok) pushQlCtlState(tabId); // show:false → 遮罩/底条拆除 + 标签回普通样式
  return r;
});
// 开/关面板动画：渲染进程发一次 {action, tabId, from, to}（窗口相对 DIP），主进程按帧插值（open 220ms / close 300ms），
// 与 CSS panel-in/panel-out 同一条 cubic-bezier（ql-geometry.easeSwift）；新请求即取消旧插值。
ipcMain.on('ql:view-anim', (_e, { action, tabId, from, to }) => {
  // 切标签 / 拖宽开始：停掉旧插值，防止它用旧 rect 覆盖刚同步的正确 bounds（审查 #1）
  if (action === 'cancel') { if (qlAnimDriver) qlAnimDriver.stop(); return; }
  const q = ensureQlViews();
  if (!q || !tabId || !from || !to) return;
  const okRect = r => [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width >= 0 && r.height >= 0;
  if (!okRect(from) || !okRect(to)) return;
  const size = win.getContentSize();
  const a = slotToViewBounds(from, size); // from 侧 clamp 防越界（Review Focus 2）
  const b = to; // to 允许越出窗口（关闭时网页滑出右缘退场；子 view 会被窗口裁剪，不会重排）
  q.setBounds(tabId, a); // 起跑位与 CSS 动画起点一致
  qlDiag('[view-anim] ' + action + ' tab=' + tabId);
  const drv = ensureQlAnimDriver();
  if (drv) drv.run(tabId, a, b, action === 'close' ? 300 : 220); // 关闭滑出放慢一点（验收反馈）；开启保持 220 与 panel-in 同步
});

// ---------- 配置 / 杂项 ----------
ipcMain.handle('config:set', (_e, patch) => {
  config = { ...config, ...patch };
  saveConfig();
  if (patch.appearance) nativeTheme.themeSource = patch.appearance;
  if (patch.palette && win && !win.isDestroyed()) win.setBackgroundColor(windowBg());
  return config;
});
// 渲染进程按当前主题算好颜色后，同步给 Windows 右上角的窗口按钮
ipcMain.on('window:overlay', (_e, color, symbolColor) => {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return;
  try { win.setTitleBarOverlay({ color, symbolColor, height: 44 }); } catch { }
});
// 删除会话：把对话记录 (.jsonl) 和同名的附属目录移到回收站
ipcMain.handle('session:delete', async (_e, sessionId) => {
  const s = scanner.scan().find(x => x.id === sessionId);
  if (!s) return { ok: false, error: '找不到这个会话的记录文件' };
  const root = path.resolve(scanner.PROJECTS_DIR) + path.sep;
  const file = path.resolve(s.file);
  if (!file.startsWith(root) || !file.endsWith('.jsonl')) return { ok: false, error: '路径不在 Claude 会话目录里，已拒绝' };
  try {
    await shell.trashItem(file);
    const side = file.slice(0, -'.jsonl'.length);
    if (fs.existsSync(side) && fs.statSync(side).isDirectory()) await shell.trashItem(side);
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
  const drop = list => (list || []).filter(id => id !== sessionId);
  const aliases = { ...config.aliases }; delete aliases[sessionId];
  config = { ...config, archived: drop(config.archived), pinnedSessions: drop(config.pinnedSessions), aliases };
  saveConfig();
  return { ok: true, state: buildState() };
});
ipcMain.handle('dialog:pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: '选择项目目录' });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('shell:openPath', (_e, p) => shell.openPath(p));
ipcMain.handle('clipboard:readText', () => clipboard.readText());
ipcMain.handle('clipboard:writeText', (_e, t) => clipboard.writeText(t));
// Electron 45 的 clipboard 接口是异步的，也没有 readImage 了；用 has('image/png') 判断
ipcMain.handle('clipboard:hasImage', async () => {
  try { return !!(await clipboard.has('image/png')); } catch { return false; }
});
ipcMain.handle('util:normCwd', (_e, p) => scanner.normCwd(p));

// ---------- 窗口 ----------
function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 860,
    minHeight: 500,
    title: 'CLI-desk',
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    backgroundColor: windowBg(),
    // 无边框标题栏，Windows 右上角保留系统按钮（颜色由渲染进程同步）
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'win32'
      ? { color: windowBg(), symbolColor: isDark() ? '#c2c0b6' : '#3d3d3a', height: 44 }
      : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      plugins: true, // 内置 PDF 阅读器
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 终端里的网页链接用系统浏览器打开，不在应用里弹新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) openUrl(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:\/\//i.test(url)) openUrl(url); } });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  // 渲染进程 boot 链路诊断（[ac-boot] 前缀，见 app.js acBootLog）转发进 acDbg：
  // 不开 DevTools 也能从 auto-continue.log 追溯"重启自动恢复"每一步。
  // console-message 的参数形态随 Electron 版本不同（旧: level,message,…；新: 详情对象），两种都接。
  win.webContents.on('console-message', (ev, level, message) => {
    const m = (ev && typeof ev === 'object' && typeof ev.message === 'string') ? ev.message : message;
    if (typeof m === 'string' && m.includes('[ac-boot]')) acDbg('[R] ' + m);
  });
  // 关闭流程:点关闭 = 收进托盘,应用/引擎/会话全部留后台继续跑;
  // 真实退出只从托盘菜单"退出 CLI-desk"(quitApp 置 appQuitting 后 close 才放行)。
  // 要停引擎用侧边栏的停止按钮。
  win.on('close', e => {
    if (!appQuitting) {
      e.preventDefault();
      win.hide();
      return;
    }
  });
}

app.setName('CLI-desk');
if (process.platform === 'win32') app.setAppUserModelId('cli-desk');
app.whenReady().then(() => {
  registerFileProtocol();
  createWindow();
  createTray();
  startWatch();
  ensureQlBridge(); // 接管桥管道服务器（计划②；不依赖 win，ready 即起）
  ensureQlOpsStack(); // 接管桥 CDP 栈（计划② Task 4；getWc 惰性取 qlViews，不依赖 win）
  if (config.remoteEnabled) ensureRemote(); // 手机远程 sidecar（不依赖 win；关窗进托盘后仍存活）
  pruneStatuslineCache();
  watchUsage();
  setInterval(() => send('usage:update', readUsage()), 60000);
  // 手动启动:开机不再自动拉引擎;开 Strata 时才级联起 Hindsight(svc:start strata → sequence)。
  // 每 3s 刷新状态推给渲染层(终端里起的实例也会被探测收养)。
  setInterval(() => { svcManager.refresh().catch(() => { }); }, 3000);
});
app.on('window-all-closed', () => {
  for (const t of terms.values()) { try { t.proc.kill(); } catch { } }
  terms.clear();
  app.quit();
});

// ---------- 自检（仅在设置 CCS_SELFTEST 环境变量时运行）----------
if (process.env.CCS_SELFTEST) {
  const out = process.env.CCS_SELFTEST;
  // 窗口被遮挡时 Chromium 不重绘：先拍一张触发重绘（丢弃），等一下再拍正式的
  const snap = async (name) => {
    await win.webContents.capturePage(undefined, { stayAwake: true });
    await new Promise(r => setTimeout(r, 250));
    const img = await win.webContents.capturePage(undefined, { stayAwake: true });
    fs.writeFileSync(path.join(out, name), img.toPNG());
  };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  app.whenReady().then(async () => {
    win.webContents.on('console-message', e => console.log('[renderer]', e.level, e.message, e.sourceId + ':' + e.lineNumber));
    win.webContents.on('preload-error', (_e, p, err) => console.log('[preload-error]', p, err));
    // 测试脚本把页面标题设成 "SNAP:名字" 就截一张图
    win.on('page-title-updated', (e, title) => {
      title = String(title);
      if (title.startsWith('SNAP:')) { e.preventDefault(); snap(title.slice(5) + '.png'); }
      if (title.startsWith('SCREEN:')) { e.preventDefault(); screenShot(title.slice(7) + '.png'); }
      if (title.startsWith('WIN:')) { // 测试指令：WIN:move:dx:dy / WIN:size:dw:dh / WIN:min / WIN:restore
        e.preventDefault();
        const [, op, a, b] = title.split(':');
        const bd = win.getBounds();
        if (op === 'move') win.setBounds({ ...bd, x: bd.x + +a, y: bd.y + +b });
        if (op === 'size') win.setBounds({ ...bd, width: bd.width + +a, height: bd.height + +b });
        if (op === 'min') win.minimize();
        if (op === 'restore') win.restore();
      }
    });
    // 屏幕截图：临时置顶窗口，直接截屏幕上这块区域（应用内截图拍不到别的程序的子窗口）
    const screenShot = async name => {
      win.setAlwaysOnTop(true); win.focus();
      await wait(500);
      const b = win.getBounds(), sf = screen.getDisplayMatching(b).scaleFactor;
      let [x, y, w, h] = [b.x, b.y, b.width, b.height].map(v => Math.round(v * sf));
      const file = path.join(out, name).replace(/'/g, "''");
      const ps = `Add-Type -AssemblyName System.Drawing; $bmp = New-Object System.Drawing.Bitmap ${w}, ${h}; $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen(${x}, ${y}, 0, 0, $bmp.Size); $bmp.Save('${file}')`;
      await new Promise(r => spawn('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }).on('exit', r));
      win.setAlwaysOnTop(false);
    };
    await new Promise(r => win.webContents.once('did-finish-load', r));
    await wait(1500);
    await snap('1-sidebar.png');
    const dir = process.env.CCS_SELFTEST_DIR;
    if (dir) {
      await win.webContents.executeJavaScript(`api.normCwd(${JSON.stringify(dir)}).then(k => newSessionIn(${JSON.stringify(dir)}, k))`);
      await wait(9000);
      win.show(); win.focus(); win.webContents.invalidate(); await wait(800);
      await snap('2-new-session.png');
      const info = await win.webContents.executeJavaScript(`JSON.stringify({ tabs: [...tabs.values()].map(t => ({ sid: t.sessionId, alive: t.alive, cols: t.term.cols, rows: t.term.rows, text: (() => { const b = t.term.buffer.active; const out = []; for (let i = 0; i < b.length; i++) { const l = b.getLine(i)?.translateToString(true); if (l && l.trim()) out.push(l); } return out.slice(0, 40); })() })), tabbar: document.querySelector("#tabbar").children.length, homeHidden: document.querySelector("#home").classList.contains("hidden"), pending: document.querySelectorAll(".sess.pending").length })`);
      fs.writeFileSync(path.join(out, 'tabs.json'), info);
      // 可选：执行一个探测脚本（文件路径），结果写到 probe.json
      if (process.env.CCS_SELFTEST_JS) {
        const js = fs.readFileSync(process.env.CCS_SELFTEST_JS, 'utf8');
        const res = await win.webContents.executeJavaScript(js);
        fs.writeFileSync(path.join(out, 'probe.json'), typeof res === 'string' ? res : JSON.stringify(res, null, 2));
        win.focus(); win.webContents.invalidate(); await wait(600);
        await snap('3-probe.png');
      }
    }
    for (const t of terms.values()) { try { t.proc.kill(); } catch { } }
    terms.clear();
    app.exit(0);
  });
}
