# 速览窗内嵌浏览器一期 · 计划①：View 层 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 速览窗用户网页从"attach 外来 ego 窗口"改为 cli-desk 自己的 WebContentsView 内嵌渲染：bounds 跟随面板槽位、开/关动画对称且网页跟随滑动；agent 标签本期仍走 ego watcher。

**Architecture:** 主进程新增 `ql-views` 模块管 WebContentsView 生命周期（创建/显隐/bounds/导航/关闭），渲染进程 quicklook.js 的网页标签从 hwnd/ego-helper 切到 tabId/view 通道；槽位矩形由渲染进程 IPC 上报、主进程 `setBoundsView`；开合动画由主进程按帧插值（与 CSS 同一条 cubic-bezier）。纯逻辑（bounds 换算/缓动/插值）拆进无 electron 依赖的 `ql-geometry.js` 用 node:test 单测；Electron 壳行为用独立 smoke 脚本 + 手动检查验收。

**Tech Stack:** Electron 45.3.0（WebContentsView）；CommonJS；node:test（内置，无新依赖）。

**Spec:** `docs/superpowers/specs/2026-12-25-quicklook-embedded-browser-design.md`。本计划覆盖其 §1（view 层）、§8（面板 chrome）与 §9 中"删 ql:openWeb"一条；§2–§7（控制状态机/遮罩/底部条/快照/操作/任务语义/桥接口）与 §9 其余拆除在计划②③。

## Global Constraints

- Electron 45.3.0（package.json devDependencies `electron ^45.3.0`）。
- 渲染层保持纯 HTML/CSS/JS：只经 preload api 面与 qlView* 通道，渲染进程不直接 require electron 模块。
- 网页 view 的 session partition 固定为 `persist:ql-web`（与 cli-desk 主界面隔离）。
- bounds 单位 = 相对主窗口的 DIP；main.js 现有 `physical()` 换算只服务 ego 窗口，view 不复用。
- agent 标签本期仍走 ego：watcher（main.js ~1000–1060）、`ego-helper.ps1`、`ql:show/ql:anchor/ql:nav/ql:close`（hwnd 系通道）一律不动。
- 诊断日志只写 `E:\Workstation\99-temp\ql-diag.log`；产物不落 C 盘。
- 每任务一个 commit，commit 后直接推 origin/main（项目约定）。

## Review Focus

1. 开着 view 拖面板宽度条 / 改窗口大小：bounds 必须跟住槽位、 settle 内不错位（Task 1 clamp 单测 + Task 3 手动步 5）。
2. URL 加载未结束就重开标签或开面板：槽位未布局 → bounds 为 0/NaN 时不得把 view 送去 (0,0) 或使其不可见（Task 1 clamp 单测 + Task 3 手动步 6）。
3. view 加载中途切标签 / 关标签：不留孤儿 view 进程、不串页（Task 2 smoke：加载中途 close；Task 3 手动步 7）。
4. 显示缩放 ≠100%（125%/150%）：view 与槽位像素对齐（Task 3 手动步 8）。
5. agent ego 标签与 view 标签并存：watcher 认领、activate/隐藏、后台列表不混淆两类标签（Task 3 手动步 9 回归）。

---

### Task 1: ql-geometry 纯逻辑模块 + 单测

**Files:**
- Create: `src/ql-geometry.js`
- Test: `tests/ql-geometry.test.js`

**Interfaces:**
- Consumes: 无（纯函数，CommonJS，不得 require electron）。
- Produces（计划②③与 Task 4 复用，签名锁定）:
  - `slotToViewBounds(rect, win) -> {x, y, width, height}`：rect 为槽位 client rect（视口坐标），win 为 `{width, height}`；输出 clamp 后：`x/y ≥ 0`、`width/height ≥ 0`、`x+width ≤ win.width`、`y+height ≤ win.height`（clamp 不抛错）。
  - `easeSwift(t) -> number`：cubic-bezier(.16, 1, .3, 1) 的求值实现（先解 x(s)=t 再取 y(s)；牛顿或二分均可），t∈[0,1]，端点精确 0/1。
  - `interpolateRect(from, to, t) -> {x, y, width, height}`：逐分量线性插值。

- [ ] **Step 1: 写失败测试 `tests/ql-geometry.test.js`**（node:test + node:assert）

```js
const test = require('node:test');
const assert = require('node:assert');
const g = require('../src/ql-geometry.js');
test('slotToViewBounds passthrough', () => {
  assert.deepStrictEqual(g.slotToViewBounds({x:10,y:20,width:100,height:50},{width:800,height:600}), {x:10,y:20,width:100,height:50});
});
test('slotToViewBounds clamps negative origin', () => {
  assert.deepStrictEqual(g.slotToViewBounds({x:-5,y:-5,width:10,height:10},{width:100,height:100}), {x:0,y:0,width:10,height:10});
});
test('slotToViewBounds clamps overflow', () => {
  assert.deepStrictEqual(g.slotToViewBounds({x:90,y:90,width:50,height:50},{width:100,height:100}), {x:90,y:90,width:10,height:10});
});
test('easeSwift endpoints + monotonic + ease-out front-loaded', () => {
  assert.strictEqual(g.easeSwift(0), 0); assert.strictEqual(g.easeSwift(1), 1);
  let prev = 0;
  for (let t = 0.05; t <= 1.0001; t += 0.05) { const v = g.easeSwift(t); assert.ok(v >= prev - 1e-9, `not monotonic at ${t}`); prev = v; }
  assert.ok(g.easeSwift(0.3) > 0.6, 'expected front-loaded ease-out');
});
test('interpolateRect endpoints and midpoint', () => {
  const from = {x:0,y:0,width:10,height:10}, to = {x:14,y:4,width:20,height:30};
  assert.deepStrictEqual(g.interpolateRect(from, to, 0), from);
  assert.deepStrictEqual(g.interpolateRect(from, to, 1), to);
  assert.deepStrictEqual(g.interpolateRect(from, to, 0.5), {x:7,y:2,width:15,height:20});
});
```

- [ ] **Step 2: 跑测试确认失败** — Run: `node --test tests/` — Expected: FAIL（`Cannot find module '../src/ql-geometry.js'`）。
- [ ] **Step 3: 实现 `src/ql-geometry.js`** — 三个导出按上面签名；cubic-bezier 求解用二分（x(s) 单调），精度 1e-6 足够。
- [ ] **Step 4: 跑测试确认通过** — Run: `node --test tests/` — Expected: 5 pass。
- [ ] **Step 5: Commit** — `git add -- src/ql-geometry.js tests/ql-geometry.test.js && git commit -m "feat: ql-geometry 纯逻辑（bounds clamp/缓动/插值）+ 单测" -- src/ql-geometry.js tests/ql-geometry.test.js` 后推 origin/main。

---

### Task 2: ql-views 视图生命周期模块 + IPC + preload + smoke 脚本

**Files:**
- Create: `src/ql-views.js`
- Create: `scripts/ql-view-smoke.js`
- Modify: `src/main.js`（注册通道）、`src/preload.js`（暴露 api）

**Interfaces:**
- Consumes: electron（`WebContentsView`）；无 ql-geometry 依赖（bounds 由渲染进程算好送来）。
- Produces（计划②③复用，签名锁定）:
  - `src/ql-views.js` 导出 `createQlViews({ win, emit })`：`emit(ev)` 把事件经 `win.webContents.send('ql:event', ev)` 转发给渲染进程。方法：
    - `open(tabId, url)`：建 `new WebContentsView({ webPreferences: { partition: 'persist:ql-web' } })`，经 `win.contentView.addChildView(view)` 挂入（E45 API），加载 url；**不调用 webContents.focus()**（view 打开不得抢终端焦点，spec 反目标）。事件：成功 `{type:'view-loaded', tabId, url, title}`（title 取 `view.webContents.getTitle()`，did-finish-load 时）、失败 `{type:'view-failed', tabId, url}`（did-fail-load）、导航 `{type:'view-nav', tabId, url}`（did-navigate / did-navigate-in-page）、崩溃 `{type:'view-gone', tabId}`（render-process-gone）。
    - `setBounds(tabId, rect)`、`setVisible(tabId, visible)`、`close(tabId)`（销毁 view 并 `removeChildView`）、`nav(tabId, n)`（1=back 2=forward 3=reload）、`getURL(tabId)`、`has(tabId)`。
  - IPC（main.js）：handle `ql:view-open` (_e, {tabId, url})；on `ql:view-bounds` (_e, {tabId, rect})；on `ql:view-show` (_e, {tabId, visible})；on `ql:view-nav` (_e, {tabId, n})；handle `ql:view-close` (_e, {tabId})。
  - preload.js api 新增：`qlViewOpen({tabId,url})`、`qlViewBounds({tabId,rect})`、`qlViewShow({tabId,visible})`、`qlViewNav({tabId,n})`、`qlViewClose({tabId})`（invoke/on 与上对应）；view-* 事件复用现有 `onQlEvent`。
  - smoke 脚本退出码 0 = PASS，末行 `SMOKE PASS`。

- [ ] **Step 1: 写 smoke 脚本 `scripts/ql-view-smoke.js`**（测试先行）：独立 electron 脚本——建隐藏 `BrowserWindow`(800×600) + `createQlViews`；① `open('t1','https://example.com/')`，等 `view-loaded`（10s 超时即 FAIL exit 1），断言 `getURL('t1')` 含 example.com；② `setBounds('t1',{x:0,y:0,width:400,height:300})` 后断言 `view.getBounds()` 等于该值（取 view 引用经 `has`/内部表皆可，断言以实际 bounds 生效为准）；③ `nav('t1',3)` 不抛错；④ 另开 `open('t2', <同 url>)` 后立即 `close('t2')`（加载中途关闭），不抛错；⑤ 全部通过打印 `SMOKE PASS` 并 `app.quit()` exit 0。
- [ ] **Step 2: 跑 smoke 确认失败** — Run: `npx electron scripts/ql-view-smoke.js` — Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现 `src/ql-views.js` + main.js 通道注册 + preload 暴露** — 按 Interfaces 的签名与事件名；事件转发走 `emit`。
- [ ] **Step 4: 跑 smoke 确认通过** — Run: `npx electron scripts/ql-view-smoke.js` — Expected: 末行 `SMOKE PASS`，exit 0。
- [ ] **Step 5: Commit** — `git add -- src/ql-views.js scripts/ql-view-smoke.js src/main.js src/preload.js && git commit -m "feat: ql-views WebContentsView 生命周期模块 + IPC + smoke" -- ...` 后推 origin/main。

---

### Task 3: 渲染进程网页标签切到 view 通道

**Files:**
- Modify: `src/renderer/quicklook.js`、`src/main.js`（删 `ql:openWeb` handler，现 main.js:979–990）

**Interfaces:**
- Consumes: Task 2 的 `api.qlViewOpen/qlViewBounds/qlViewShow/qlViewNav/qlViewClose` 与 `view-loaded/view-nav/view-failed/view-gone` ql:event；现有 `openPanel(kind, opts)`（panel.js，返回 `{actions, body, onClose}`）、`qlPlace()`（quicklook.js:221，槽位选择器 `#side-panel .web-slot`）。
- Produces: quicklook.js 标签 item 模型扩展：网页 view 标签 `{id, view:true, url, title, agent:false}`（**无 hwnd**）；判定函数 `isWebTab(x) = !!(x && x.view)`（与现有 `isNative(x)`（hwnd 系，agent/ego 标签）互斥）；`qlSyncBounds(it)` = 槽位 rect → `api.qlViewBounds({tabId: it.id, rect})`。

- [ ] **Step 1: 改写 `qlOpenWeb(url)`（quicklook.js:153）** — 建 item `{id, view:true, url, title: url}` 入 `ql.items`；`api.qlViewOpen({tabId: it.id, url})`；loading 文案改"正在内嵌打开…"；`view-loaded` 事件回写 `it.url/it.title` 并重渲标签；`view-failed` 走现有 `it.error` 展示路径；等待期间标签被关则 `api.qlViewClose(it.id)`（对齐现有 :171 的竞态处理）。
- [ ] **Step 2: `qlShowNative(it)`（:186）与 `qlActivate(it)`（:40）分支 `isWebTab`** — view 标签：openPanel 外壳不变（`.web-slot` 占位），随后 `qlSyncBounds(it)` + `api.qlViewShow({tabId: it.id, visible:true})`；`onClose` 回调里 `qlViewShow(false)`；activate 时对其余 view 标签 `qlViewShow(false)`（对齐 :42 的 hwnd 隐藏循环）。
- [ ] **Step 3: `qlPlace()`（:221）view 分支** — 槽位 rect 改送 `api.qlViewBounds`（替代 `api.qlAnchor`）；对 `.web-slot` 挂 ResizeObserver（回调 `qlSyncBounds(活动 view 标签)`），面板改宽/窗口 resize 即跟随。
- [ ] **Step 4: 工具栏 chrome（§8）** — back/forward/reload 动作改 `api.qlViewNav({tabId, n:1/2/3})`（现 :209–211 的 ego appcmd 分支对 view 标签替换）；URL 显示随 `view-nav` 事件回写 `it.url`。
- [ ] **Step 5: `qlCloseItem(it)`（:53）view 分支** — `api.qlViewClose({tabId: it.id})`；`qlToBackground`/`qlRestoreBg` 对 view 标签用 `qlViewShow(false/true)`（后台 = 隐藏 view，不销毁）。
- [ ] **Step 6: main.js 删 `ql:openWeb` handler（:979–990）及其 ego --app 启动调用** — `ql:status`、watcher、ego-helper、hwnd 系通道全保留（agent 标签用）。
- [ ] **Step 7: 手动验收（`npm start`）** — ① 开 bing 标签：网页内嵌且四边贴合槽位；点网页内链接可输入可点击（焦点自然进 view）。② 拖 `#panel-resizer` 改宽：view 跟随、不错位（Review Focus 1）。③ 加载中途重开标签：无 (0,0) 闪现、无不可见（Review Focus 2）。④ 加载中途关标签：无串页（Review Focus 3）。⑤ 显示缩放 125%/150% 各看一次：像素对齐（Review Focus 4）。⑥ 焦点争用（spec 风险节）：view 打开后终端会话仍能直接键入、焦点不被 view 抢走；点网页内输入框后焦点才进 view。
- [ ] **Step 8: agent 标签回归（Review Focus 5）** — `ego-browser nodejs` 建 task space + goto → 🤖 标签出现、点击显示贴面板、× 进后台、恢复，全链路不回归。
- [ ] **Step 9: Commit** — `git add -- src/renderer/quicklook.js src/main.js && git commit -m "feat: 速览窗网页标签切 WebContentsView（open/bounds/nav/close/激活）+ 删 ql:openWeb" -- src/renderer/quicklook.js src/main.js` 后推 origin/main。

---

### Task 4: 开/关动画对称 + 网页跟随滑动

**Files:**
- Modify: `src/renderer/style.css`、`src/renderer/panel.js`（closePanel 流程）、`src/main.js`（插值驱动）

**Interfaces:**
- Consumes: `ql-geometry` 的 `easeSwift(t)`、`interpolateRect(from,to,t)`（Task 1）；panel.js 的 `openPanel/closePanel`；Task 2 的 view 表（setBounds 复用）。
- Produces: CSS 契约 `#side-panel.panel-out` + `@keyframes panel-out { to { opacity: 0; transform: translateX(14px); } }`，时长 `.22s var(--ease-swift)`；IPC `ql:view-anim`（on, `{action:'open'|'close', from, to}`，rect 为窗口相对 DIP）→ 主进程 220ms 按帧（~16ms 定时）`interpolateRect` + `easeSwift` 驱动 `setBoundsView`；新 anim 请求或标签切换即取消旧插值。

- [ ] **Step 1: style.css 加 `panel-out` keyframes 与 class**（现 `#side-panel` :603–608 只有 panel-in）。
- [ ] **Step 2: panel.js `closePanel` 改造** — 面板开且有活动 view 标签时：加 `.panel-out` 类 + 发 `ql:view-anim {action:'close', from: 槽位rect, to: 槽位rect右移14px}`；`animationend`（兜底 260ms 定时器）后才加 `hidden`（现 closePanel 直接 hidden）。
- [ ] **Step 3: 开面板路径** — openPanel 渲染出 `.web-slot` 后发 `ql:view-anim {action:'open', from: 槽位rect右移14px, to: 槽位rect}`；view 的 setBounds 插值与 CSS 滑动同步起跑。
- [ ] **Step 4: main.js `ql:view-anim` handler** — 按 Interfaces 实现插值循环与取消；bounds 仍经 `slotToViewBounds` clamp（防 from/to 越界）。
- [ ] **Step 5: 手动验收** — 开/关速览窗各三次：网页与面板框同速滑入滑出、无跳变；网页全程不透明（原生 view 无 alpha，符合 spec）；动画期间拖 resizer 不炸（插值取消路径）。
- [ ] **Step 6: Commit** — `git add -- src/renderer/style.css src/renderer/panel.js src/main.js && git commit -m "feat: 速览窗开合动画对称 + 网页跟随滑动（主进程插值）" -- src/renderer/style.css src/renderer/panel.js src/main.js` 后推 origin/main。
---

## 遗留事项（最终审查 deferred + 验收后续，2026-12-25 收尾迁移）

> 原 ledger `.superpowers/sdd/2026-12-25-quicklook-embedded-view-layer/` 随收尾删除，持久内容迁至此。计划①（View 层）2026-12-25 用户验收全部通过（含三轮复测），测试 44/44，已推 origin/main。

**待最终确认后移除（计划①自身收尾）：**
- 拖宽错位诊断埋点：渲染端 `[bounds]`（节流）/ `[bounds-force] drag-end`（quicklook.js）+ 主进程 `[bounds-applied]`（main.js ql:view-bounds handler）。用户第三轮复测"暂无发现错误，以后出现再告诉你"——待彻底确认不再现后删除（日志 E:\Workstation\99-temp\ql-diag.log，1MB 轮转）。

**计划②③待办（接管桥 / ego 拆除）：**
- `ql:view-open` URL scheme 白名单（防御深度，仅放行 http/https）。
- 隐藏 view（QL_MAX_WEB=8 淘汰后仍驻留）无 throttle/销毁策略——重评内存策略。
- 删 preload.qlOpenWeb 死代码；渲染端 pv-miss 死分支清理（ego 遗留）。
- back/forward 按钮无 disabled 态（主进程 nav 已有 canGo 守卫，UI 态未做）。
- pv-miss loading/error 文案被 view 盖住（ego 版同款既有行为，非回归）——计划③清理。
- 新文件缺末尾换行（风格，deferred #7）。
- agent 标签全链路验证：watcher/认领代码计划①未动，计划②真实开 agent 页面时一并验证（两个遗留"新标签页 - ego"隐藏窗口 hwnd 197116/262332 可用）。

**已定格的动画参数（用户 2026-12-25 确认"这个速度可以"，勿再调）：** 开启滑入 220ms；关闭=面板框 .22s 淡出 + 网页滑出 300ms 独立播完，view 隐藏由 closePanel CLOSE_TOTAL=330ms 门控。
