# cli-desk 性能重构(A 方案定点拆热点)实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按已批准设计把 cli-desk 稳态周期工作量降 ≥50%、4 进程内存 434MB→≤370MB(冲刺 350)、CPU 降 ≥30%,手感只许变快。

**Architecture:** 主进程门控广播(services 变化键 / sessions 指纹 / 版本号移出轮询 / 死通道移除),渲染层统一节拍器+隐藏暂停+DOM 双保险+scrollback 收缩,配套测量设施(按角色内存脚本+tick 计数器)做同口径前后对比。

**Tech Stack:** Electron(CommonJS,无构建)、node-pty、xterm.js、node:test(`node --test tests/`)、PowerShell 5.1(脚本纯 ASCII)。

**Spec:** `docs/superpowers/specs/2026-12-28-perf-refactor-design.md`(已获用户批准,含审查修订 83f0d32)

## Global Constraints

- 每任务结束:`node --check src/main.js src/services.js src/preload.js src/renderer/app.js` 全过 + `node --test tests/` 全绿(基线 164,Task 2 后 166)
- 不新增任何依赖
- 注释中文,与现有代码风格一致;改动处留一行"为什么"
- 每次 commit 后立即推 origin/main:`https_proxy=http://127.0.0.1:7897 http_proxy=http://127.0.0.1:7897 git push origin main`;推送失败先查 Clash(9097 API,节点大面积死亡时换活节点,见 99-temp/clash-fix.mjs 模式)
- commit message 末尾附 `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- 重启只用 `powershell -NoProfile -ExecutionPolicy Bypass -File E:\Workstation\05-scripts\cli-desk-restart-detached.ps1`,且放在全部提交推送之后(重启会打断本会话,钩子自动续接)
- 唯一允许的行为变化:终端 scrollback 10000→3000(Task 6);其余可见行为不变

## Review Focus

- M1 比较键只含被消费字段——将来新消费者读 pid/since/health 会被静默吞变化 → Task 2 实现处注释明示"加消费者必须加键",测试钉住"状态变必发、health 抖动必不发"
- `win.hide()` 时 visibilitychange 是否真触发不确定 → Task 7 实现后,Task 8 装机实测"收进托盘 5 分钟 __perf 计数零增长";不触发则在同任务补主进程 hide/show 事件经 IPC 驱动暂停
- M3 版本号:svcPoll 每 2s 整板 innerHTML 重绘,不缓存合并则 2s 后版本号消失(违背"冻结显示") → Task 5 缓存合并步骤 + Task 8 清单"开面板等 10 秒版本行仍在"
- R3 全量 JSON 哈希若漏字段会吞合法更新(主题/配置变化不重绘) → 哈希对象就是渲染层收到的完整 state(含 config/dark),Task 8 清单"切 palette 立即生效"
- R1 节拍器若改掉首跑时机,启动后侧边栏前几秒无数据 → Task 7 保留各任务现有立即调用,Task 8 清单"启动即有数据"

---

### Task 1: 测量设施(P1 脚本 + P2 计数器)

**Files:**
- Create: `scripts/perf-memory.ps1`
- Create: `scripts/perf-baseline.md`
- Modify: `src/main.js`(perf 计数器对象 + 4 处自增 + `perf:stats` IPC)
- Modify: `src/preload.js`(perfStats 绑定)
- Modify: `src/renderer/app.js`(`window.__perf` 对象 + 5 处自增)

**Interfaces:**
- Consumes: 无(首任务)
- Produces: main 侧 `perf` 对象,键:`svcStatusEmitted/trayRebuilds/sessionsBroadcasts/sessionsNoop/svcDetailCalls/metricsCalls`(后两个键 Task 4 才自增);IPC `perf:stats` → `{...perf}` 快照;preload `api.perfStats()`;渲染层 `window.__perf`,键:`strataMini/clashMini/tree/svcPoll/renderAll/applyStateSkips`(applyStateSkips 由 Task 6 自增)。Task 8 验收读数全靠这些。

- [ ] **Step 1: 写 `scripts/perf-memory.ps1`(纯 ASCII,PS 5.1 无 BOM 陷阱)**

合并 99-temp/mem-probe.ps1 与 proc-role.ps1 为按角色口径:Win32_Process 命令行匹配 `--type=([a-z-]+)`(main.js 兜底 'main'),逐进程输出 `PID / role / WS MB / Priv MB`,末行 `TOTAL WS: N MB`。与 2026-12-28 基线同口径。

- [ ] **Step 2: 写 `scripts/perf-baseline.md`**

内容:①基线表(2026-12-28 实测):4 进程 WS 合计 434MB(main 128/renderer 145/gpu 115/utility 46);②代码推导的稳态周期表(改前):main svc:status+托盘重建 20 次/分、usage 广播 1 次/分+watch 防抖、sessions 空闲≈0/活跃按变化、svc:metrics 与 svcDetail 按渲染层轮询;renderer strataMini 20/分、clashMini 12/分、tree 1/分、svcPoll 30/分(面板开时,内含 localVersions powershell ~1 次/60s 缓存未命中);③测量方法:内存=`powershell -File scripts\perf-memory.ps1`;CPU=30 秒 TotalProcessorTime 差值(给出 Get-Process Measure-Object 前后差值的 4 行命令);计数=渲染层 DevTools console `__perf` 与 `api.perfStats().then(console.log)`,取 T0/T1 差值除以间隔分钟;④空的"改后"对照表模板(目标列:≤370MB、周期工作量 -50%、CPU -30%)。

- [ ] **Step 2b: 改前 scrollback 基线(趁旧代码还在跑,立刻取数)**

Run: `powershell -NoProfile -File E:\Workstation\01-apps\CLI-desk\scripts\perf-memory.ps1`
把 renderer 进程当前 WS 写进 perf-baseline.md 基线表,注明"scrollback=10000 时代、当时终端数未记录"。改后(Task 8)记录 renderer WS+termsOpen,若终端数差异大则归因时注明不可干净分离。

- [ ] **Step 3: main.js 加计数器与 IPC**

在 `const svcManager = services.createManager({` 之前加:

```js
// ---------- 性能计数(P2,测量用;开销可忽略,无常驻副作用) ----------
const perf = { svcStatusEmitted: 0, trayRebuilds: 0, sessionsBroadcasts: 0, sessionsNoop: 0, svcDetailCalls: 0, metricsCalls: 0 };
ipcMain.handle('perf:stats', () => ({ ...perf, termsOpen: terms.size }));
```

(`terms` 是模块级终端 Map,handler 运行时求值无顺序问题;termsOpen 供 Task 8 记录复测时的活终端数。)

自增点:`onEvent: s => { perf.svcStatusEmitted++; send('svc:status', s); rebuildTrayMenu(); }`(637 行处);`rebuildTrayMenu()` 在 `if (!tray) return;` 之后 `perf.trayRebuilds++`;`svcDetail(which)` 函数体首行 `perf.svcDetailCalls++`;`svc:metrics` handler 首行 `perf.metricsCalls++`。

- [ ] **Step 4: preload.js 加绑定**

`svcGet` 一行附近加:`perfStats: () => ipcRenderer.invoke('perf:stats'),`

- [ ] **Step 5: renderer 加 `window.__perf` 与自增**

app.js 顶部 helper 区(`const $ =` 附近)加:

```js
window.__perf = { strataMini: 0, clashMini: 0, tree: 0, svcPoll: 0, renderAll: 0, applyStateSkips: 0 };
```

自增点:`refreshStrataMini` 函数体首行 `__perf.strataMini++`;`refreshClashMini` 函数体首行 `__perf.clashMini++`;1358 行 tree interval 回调首行 `__perf.tree++`;`svcPoll` 函数体首行 `__perf.svcPoll++`;`renderAll` 函数体首行 `__perf.renderAll++`。

- [ ] **Step 6: 验证**

Run: `node --check src/main.js && node --check src/preload.js && node --check src/renderer/app.js && node --test tests/`
Expected: 语法全过,164 pass / 0 fail

- [ ] **Step 7: Commit + push**

```bash
git add scripts/perf-memory.ps1 scripts/perf-baseline.md src/main.js src/preload.js src/renderer/app.js
git commit -m "feat(perf): 测量设施——按角色内存脚本/基线手册/tick 计数器(main+renderer+perf:stats IPC)"
```

---

### Task 2: M1 onEvent 变化门控(TDD)

**Files:**
- Modify: `src/services.js`(createManager 内 ~283 行 snapshot 附近)
- Test: `tests/services.test.js`

**Interfaces:**
- Consumes: 无新依赖
- Produces: `createManager` 的 `onEvent` 语义变更——**只在变化键(strata/hindsight/clash 各自 state + gateReady + gateReason)改变时触发**;`refresh()` 返回值不变(仍返回 snapshot)。Task 8 托盘/渲染层行为依赖此语义。

- [ ] **Step 1: 写失败测试(沿用文件内 fakeFetch/STRATA_READY/HINDSIGHT_READY 既有模式)**

```js
test('manager refresh: 稳态不重发 onEvent(M1)', async () => {
  let emits = 0;
  const opts = { strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY };
  const m = services.createManager({ fetchImpl: fakeFetch(opts), onEvent: () => { emits++; } });
  await m.refresh(); await m.refresh(); await m.refresh();
  assert.strictEqual(emits, 1); // 首必发(渲染层要初始状态),此后稳态零发
});

test('manager refresh: 状态变必发、health 抖动不发(M1)', async () => {
  let emits = 0;
  const opts = { strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY };
  const m = services.createManager({ fetchImpl: fakeFetch(opts), onEvent: () => { emits++; } });
  await m.refresh();
  opts.strata = () => ({ ...STRATA_READY, tick: 99 });        // health 变、state 仍 up:不发
  await m.refresh();
  opts.strata = () => ({ status: 'ok', loaded: false });      // up→starting:必发
  await m.refresh();
  assert.strictEqual(emits, 2);
});
```

- [ ] **Step 2: 跑测试确认 RED**

Run: `node --test tests/ 2>&1 | tail -5`
Expected: 新增两条中至少"稳态不重发"FAIL(现状每 3s 必发)

- [ ] **Step 3: 实现门控**

在 createManager 内 `snapshot()` 定义之后加:

```js
// M1:比较键=渲染层/托盘实际消费的字段(各 state+门禁)。pid/since/health 不入键——
// since 每次探针成功都刷新、health 含连接池遥测抖动,入键则稳态永不"不变";
// 将来新消费者要读别的字段,必须同步加进键,否则变化被静默吞掉。
let lastEmittedKey = null;
function emit(s) {
  const k = JSON.stringify([s.strata.state, s.hindsight.state, s.clash.state, s.gateReady, s.gateReason]);
  if (!onEvent || k === lastEmittedKey) return;
  lastEmittedKey = k;
  onEvent(s);
}
```

两处调用改走 emit:`refresh()` 里 `if (onEvent) onEvent(s);` → `emit(s);`;ensureUp 的 trySpawn 里 `if (onEvent) onEvent(snapshot());`(320 行)→ `emit(snapshot());`。stop() 不直接发事件(维持现状,下一轮 refresh 捕获变化)。

- [ ] **Step 4: 跑测试确认 GREEN**

Run: `node --test tests/ 2>&1 | tail -5`
Expected: 166 pass / 0 fail

- [ ] **Step 5: Commit + push**

```bash
git add src/services.js tests/services.test.js
git commit -m "perf(services): M1 onEvent 变化门控——比较键取被消费字段,稳态零广播"
```

---

### Task 3: M4 死额度通道移除

**Files:**
- Modify: `src/main.js`(1045-1098 额度段;1801-1802 whenReady 内调用)
- Modify: `src/preload.js`(getUsage/enableUsage/onUsageUpdate 三绑定)

**Interfaces:**
- Consumes: 无
- Produces: `usage:*` IPC 与 `watchUsage` 不复存在;`expandHome` **保留**(164 行 CLAUDE_CONFIG_DIR 还在用);`config.showUsage` 与侧边栏 strataMini `#usage` 盒子**不动**(另一数据源)。

- [ ] **Step 1: 确认零引用**

Run: `grep -rn "getUsage\|enableUsage\|onUsageUpdate\|usage:update\|usage:get\|usage:enable\|readUsage\|watchUsage\|hudUsagePath\|usageWindow\|HUD_DIR\|HUD_CONFIG\|DEFAULT_USAGE_PATH" src/ tests/ | grep -v "showUsage"`
Expected: 命中只在 main.js 额度段(1045-1098)、whenReady(1801-1802)、preload.js 三行;tests/ 零命中

- [ ] **Step 2: 删 main.js 额度段**

删 1049-1051(HUD_DIR/HUD_CONFIG/DEFAULT_USAGE_PATH)、1053-1098(hudUsagePath/usageWindow/readUsage/usageWatcher/usageTimer/watchUsage/两个 ipcMain.handle)与段注释;1052 行 `expandHome` 保留(移到 164 行使用处附近或原地留一行注释"也被 CLAUDE_CONFIG_DIR 展开使用")。删 whenReady 里 `watchUsage();`(1801)与 `setInterval(() => send('usage:update', readUsage()), 60000);`(1802)。

- [ ] **Step 3: 删 preload.js 三绑定**

删 `getUsage:`(17)、`enableUsage:`(37)、`onUsageUpdate:`(38)三行。

- [ ] **Step 4: 验证**

Run: `node --check src/main.js && node --check src/preload.js && grep -rn "usage" src/ | grep -vi "showUsage\|#usage\|usageBox\|strataMini" ; node --test tests/ 2>&1 | tail -3`
Expected: 语法过;grep 只剩无关命中;166 pass

- [ ] **Step 5: Commit + push**

```bash
git add src/main.js src/preload.js
git commit -m "perf(main): M4 移除死额度通道——usage:* IPC/watchUsage/60s 广播零消费者"
```

---

### Task 4: M2 sessions:update 指纹门控

**Files:**
- Modify: `src/main.js`(startWatch 附近 ~1031-1043)

**Interfaces:**
- Consumes: Task 1 的 `perf` 对象(sessionsBroadcasts/sessionsNoop 键已就位)
- Produces: `pushState()`(内部函数,无导出)——buildState 全量 sha1 指纹,变才 `send('sessions:update', s)`;watch 防抖与退化 10s 定时器两个 send 点都改走它。

- [ ] **Step 1: 实现 pushState 并替换两个 send 点**

startWatch 上方加:

```js
// M2:全量指纹(KB 级,精确)——没变不广播,渲染层免 no-op 全量重绘。
// 取全量 JSON 哈希而非选字段:防主题/项目/配置变化被吞。
let lastStateHash = null;
function pushState() {
  const s = buildState();
  const h = crypto.createHash('sha1').update(JSON.stringify(s)).digest('hex');
  if (h === lastStateHash) { perf.sessionsNoop++; return; }
  lastStateHash = h; perf.sessionsBroadcasts++;
  send('sessions:update', s);
}
```

(`crypto` 已在第 7 行 require。)watch 回调里 `watchTimer = setTimeout(() => send('sessions:update', buildState()), 1200);` → `setTimeout(pushState, 1200)`;catch 分支 `setInterval(() => send('sessions:update', buildState()), 10000);` → `setInterval(pushState, 10000);`。

- [ ] **Step 2: 验证**

Run: `node --check src/main.js && node --test tests/ 2>&1 | tail -3`
Expected: 语法过,166 pass

- [ ] **Step 3: Commit + push**

```bash
git add src/main.js
git commit -m "perf(main): M2 sessions:update 全量指纹门控——watch 防抖与退化定时器两点收口"
```

---

### Task 5: M3 版本号移出 2s 轮询路径

**Files:**
- Modify: `src/main.js`(svcDetail 743-761;svc:detail handler 784)
- Modify: `src/preload.js`(svcDetail 绑定)
- Modify: `src/renderer/app.js`(openServiceView 1607-1613;svcPoll 2087-2094)

**Interfaces:**
- Consumes: 无
- Produces: `svcDetail(which, opts)`——`opts.withVersions` 为真才跑 `services.localVersions()`(powershell 源头),否则返回对象**无 versions 键**;preload `api.svcDetail(which, opts)`;渲染层 `svcVersionsCache`/`svcVersionsTried`(模块级 let,openServiceView 时双双复位)——首拉 `{withVersions:true}`(拉过即置 tried,哪怕结果为 null,不重复起 powershell),后续轮询把缓存合并进渲染数据,**版本号冻结显示而非消失**。Task 7 节拍器接管 svcPoll 时保持此签名。

- [ ] **Step 1: main.js svcDetail 加 opts**

签名改 `async function svcDetail(which, opts)`;strata 分支 `versions: await services.localVersions(),` → `versions: (opts && opts.withVersions) ? await services.localVersions() : undefined,`;handler 改 `ipcMain.handle('svc:detail', (_e, which, opts) => svcDetail(which, opts));`

- [ ] **Step 2: preload.js 透传**

`svcDetail: which => ipcRenderer.invoke('svc:detail', which),` → `svcDetail: (which, opts) => ipcRenderer.invoke('svc:detail', which, opts),`

- [ ] **Step 3: renderer 缓存合并**

`let svcPollTimer = null;`(1364)旁加:

```js
let svcVersionsCache = null;   // M3:开面板首拉一次 versions,之后冻结显示(重开面板重取)
let svcVersionsTried = false;
```

openServiceView 里复位缓存:

```js
svcVersionsCache = null; svcVersionsTried = false;
if (which) { svcPoll(); svcPollTimer = setInterval(svcPoll, 2000); }
```

svcPoll 改为:

```js
async function svcPoll() {
  const which = svcView;
  if (!which) return;
  const d = await api.svcDetail(which, svcVersionsTried ? undefined : { withVersions: true });
  if (svcView !== which) return;
  if (!svcVersionsTried) { svcVersionsTried = true; if (d) svcVersionsCache = d.versions || null; }
  else if (which === 'strata' && d) d.versions = svcVersionsCache;
  $('#svc-view').innerHTML = which === 'strata' ? strataPanelHTML(d) : hindsightPanelHTML(d);
  bindSvcButtons();
}
```

(tried 标志保证 powershell 每次开面板最多起一次;strataPanelHTML 的 `d.versions || {}` 已容错 null。)

- [ ] **Step 4: 验证**

Run: `node --check src/main.js && node --check src/preload.js && node --check src/renderer/app.js && node --test tests/ 2>&1 | tail -3`
Expected: 全过,166 pass

- [ ] **Step 5: Commit + push**

```bash
git add src/main.js src/preload.js src/renderer/app.js
git commit -m "perf: M3 localVersions(powershell)移出 2s 轮询——开面板拉一次,渲染层缓存冻结显示"
```

---

### Task 6: R2 scrollback 收缩 + R3 applyState 哈希跳过

**Files:**
- Modify: `src/renderer/app.js`(505 行 scrollback;applyState 1305-1310)

**Interfaces:**
- Consumes: Task 1 的 `__perf.applyStateSkips` 键
- Produces: xterm `scrollback: 3000`(全应用唯一可见行为变化);`applyState` 对与上次完全相同的 state 直接跳过(渲染层侧第二道保险,主进程侧 M2 已门控)。

- [ ] **Step 1: scrollback 10000 → 3000**

505 行 `scrollback: 10000,` → `scrollback: 3000, // 性能重构:3000 行远超回看需要,renderer 内存大头`

- [ ] **Step 2: applyState 哈希跳过**

```js
let lastStateHash = null;
function applyState(s) {
  const h = JSON.stringify(s);
  if (h === lastStateHash) { __perf.applyStateSkips++; return; }
  lastStateHash = h;
  const paletteChanged = s.config.palette !== state.config.palette || s.dark !== state.dark;
  state = s;
  if (paletteChanged) applyTheme();
  renderAll();
}
```

(哈希对象=渲染层收到的完整 state,含 config/dark——主题、项目、配置变化都会命中"变"。boot 路径 1328-1335 直接赋值 state,不走 applyState,不受影响。)

- [ ] **Step 3: 验证**

Run: `node --check src/renderer/app.js && node --test tests/ 2>&1 | tail -3`
Expected: 语法过,166 pass

- [ ] **Step 4: Commit + push**

```bash
git add src/renderer/app.js
git commit -m "perf(renderer): R2 scrollback 10000→3000 + R3 applyState 相同 state 跳过重绘"
```

---

### Task 7: R1 统一节拍器 + 隐藏暂停

**Files:**
- Modify: `src/renderer/app.js`(4 个定时器全部收编;svcPollTimer 生命周期改由节拍器管理)

**Interfaces:**
- Consumes: Task 1 的 `__perf` 各计数键;Task 5 的 `svcPoll()` 签名(无参调用)
- Produces: `addTick(name, fn, everyMs)` / `removeTick(name)`(模块级);单个 1s 驱动 interval;`visibilitychange` hidden 时驱动空转、恢复 visible 时全部任务立即补跑。**任务名固定:'strataMini'(3s)/'tree'(60s)/'svcPoll'(2s)/'clashMini'(5s)**——Task 8 计数读数按名对齐。

- [ ] **Step 1: 节拍器定义**

插在 `// ================= 数据 =================`(1304 行)之前:

```js
// ================= 统一节拍(R1) =================
// 单个 1s 驱动全部周期任务;窗口隐藏(收托盘/最小化)全暂停,恢复立即补跑一轮。
// pty 数据流与事件驱动 IPC 不经过这里,终端输出与远程 PWA 不受影响。
const ticks = new Map();
function addTick(name, fn, everyMs) { ticks.set(name, { fn, every: everyMs, last: Date.now() }); }
function removeTick(name) { ticks.delete(name); }
setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  for (const t of ticks.values()) if (now - t.last >= t.every) { t.last = now; t.fn(); }
}, 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) for (const t of ticks.values()) t.last = 0;
});
```

- [ ] **Step 2: 收编 4 个定时器(保留各自现有立即调用,首跑语义不变)**

- 1356:`setInterval(refreshStrataMini, 3000);` → `addTick('strataMini', refreshStrataMini, 3000);`(1355 的立即调用保留)
- 1358:`setInterval(() => { renderTree(); if (!activeId) renderHome(); }, 60000);` → `addTick('tree', () => { renderTree(); if (!activeId) renderHome(); }, 60000);`
- 1364/1611/1612:删 `let svcPollTimer = null;`;openServiceView 里 `if (svcPollTimer) {...}` 与 `svcPollTimer = setInterval(svcPoll, 2000)` 改为 `removeTick('svcPoll'); if (which) { svcPoll(); addTick('svcPoll', svcPoll, 2000); }`
- 2070:`setInterval(refreshClashMini, 5000);` → `addTick('clashMini', refreshClashMini, 5000);`(addTick 的 last=now 保持"首跑在 +5s"的原语义)

- [ ] **Step 3: 验证**

Run: `grep -n "setInterval" src/renderer/app.js; node --check src/renderer/app.js && node --test tests/ 2>&1 | tail -3`
Expected: grep 只剩节拍器自己的那个 1s 驱动(与 toast 的一次性 setTimeout);语法过,166 pass

- [ ] **Step 4: Commit + push**

```bash
git add src/renderer/app.js
git commit -m "perf(renderer): R1 统一节拍器——4 定时器收编单驱动,窗口隐藏全暂停/恢复补跑"
```

---

### Task 8: 装机 + 同口径复测 + 验收报告

**Files:**
- Modify: `scripts/perf-baseline.md`(填"改后"表与结论)

**Interfaces:**
- Consumes: Task 1 的 `scripts/perf-memory.ps1`、`__perf`、`api.perfStats()`;全部前序任务
- Produces: 验收报告(提交进 `scripts/perf-baseline.md`)

- [ ] **Step 1: 全量测试 + 推送**

Run: `node --test tests/ 2>&1 | tail -3`(Expected: 166 pass)+ push origin main

- [ ] **Step 2: 重启装机(最后动作,会话会闪断,钩子自动续接)**

Run: `powershell -NoProfile -ExecutionPolicy Bypass -File E:\Workstation\05-scripts\cli-desk-restart-detached.ps1`

- [ ] **Step 3: 复测(续接后执行,应用空闲+面板关闭 5 分钟口径)**

1. 内存:`powershell -NoProfile -File E:\Workstation\01-apps\CLI-desk\scripts\perf-memory.ps1` → 填改后表,同时用 `api.perfStats()` 记 termsOpen(目标 ≤370 保底/≤350 冲刺;**报告口径**:不足不硬凑,如实写数字与归因,缺口大先与用户商量再议加杠杆)
2. CPU:perf-baseline.md 里的 30 秒 TotalProcessorTime 差值法,空闲口径 → 目标 -30%
3. 计数:T0 读 `__perf`+`api.perfStats()`,5 分钟后再读,差值/分钟 → 对照基线表算降幅(目标 ≥50%;svcStatusEmitted 稳态应趋零,sessionsNoop 应可见)
4. **隐藏暂停实测**:收进托盘 5 分钟,`__perf` 四项周期计数应零增长;若 visibilitychange 未触发(hide 不报 hidden),回到 Task 7 补主进程 hide/show → IPC 暂停通道,重走本步

- [ ] **Step 4: 手动清单(全部必须过)**

开关 strata(关→确认框→开,级联 hindsight)/模型浮窗(长按拖动+点选)/strata 面板(**开等 10 秒版本行仍在**)/hindsight 面板(重试按钮)/终端打字与滚动(回滚 3000 行够用)/切 palette 立即生效/启动即有侧边栏数据/远程 PWA 抽查。

- [ ] **Step 5: 报告落盘 + commit + push**

把改后数字、结论、清单勾选写进 `scripts/perf-baseline.md` 的"改后"表;commit("docs(perf): 验收报告——前后对照与结论")并推送。向用户中文汇报:内存/CPU/周期工作量三项前后数字 + 目标达成情况 + 清单结果。