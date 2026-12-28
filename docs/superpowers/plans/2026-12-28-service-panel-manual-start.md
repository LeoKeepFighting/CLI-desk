# 服务面板改造实施计划(手动启动 + 滑动开关 + 模型浮窗)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Strata/Hindsight 改手动控制(开 Strata 级联起 Hindsight),侧边栏行改滑动开关,Strata 行加模型选择浮窗(拖动排序+点选,停止状态下生效),面板删启停按钮并扩充 Hindsight 信息。

**Architecture:** 纯函数进 `src/services.js`(模型 config 扫描/排序/生效解析,可单测);生命周期与 IPC 进 `src/main.js`(删开机序列、确认框、models 持久化到 userData config.json、svcDetail 扩展);渲染层 `src/renderer/app.js` 改侧边栏两行+浮窗+两面板。不引入新依赖。

**Tech Stack:** Electron 45 + CommonJS + node:test(渲染层无单测,装机手验)

**Spec:** `docs/superpowers/specs/2026-12-28-service-panel-manual-start-design.md`

## Global Constraints

- 不引入新 npm 依赖;UI 风格与 clash bar / 现有 `.switch` / `.svc-*` 一致。
- UI 文案全中文;浮窗 foot 文案照 spec:"停止状态下修改;下次启动生效。顺序即优先级,未选中时用第一名。"
- 托盘语义不动:退出 CLI-desk 停引擎(级联),重启 CLI-desk 收养。
- 门禁语义不动:gateReady 逻辑不改。
- 模型语义 B:顺序与选中分开;未选中时生效模型 = 排序后第一名;排序只改顺序不改选中。
- Hindsight 无独立开关入口(唯一例外:失败时的"重试"按钮)。
- 每个 task 提交后直接推 origin/main(改动即推约定)。
- 测试命令:`node --test tests/services.test.js`(仓库无 npm test 脚本,直接 node --test)。

## Review Focus

1. `config.modelOrder`/`modelSelected` 里存着已删除的 config id → 生效模型必须回退(第一名或兜底路径),不报错不空白。→ Task 1 测试钉住。
2. 选中的 run config 文件在磁盘上被删/改坏 → 扫描自然过滤;启动时回退 `STRATA_CFG` 兜底 + toast 警告。→ Task 1 测试 + Task 4 toast。
3. 开关过渡中(starting/stopping)连点 → 一律忽略;探测到达目标态前开关禁用。→ Task 3 实现,Task 6 手验。
4. Strata up + Hindsight down → 行内红点"启动失败"+重试按钮;重试只拉 hindsight 不动 strata;期间门禁拦新会话。→ Task 1/2 manager 测试 + Task 6 手验。
5. `E:\Strata\install` 里有坏 JSON / 非 `strata-*.json` 文件 → 扫描跳过,浮窗其余条目正常。→ Task 1 测试钉住。
6. 停止时引擎正在生成/排队 → 拒绝停(toast),不进确认框,引擎不动。→ Task 2 保持现有忙检查语义,Task 6 手验。

---

### Task 1: services.js 模型配置纯函数

**Files:**
- Modify: `src/services.js`
- Test: `tests/services.test.js`(追加);fixtures: `tests/fixtures/model-configs/`(新建)

**Interfaces:**
- Consumes: 无(纯函数)
- Produces(后续 task 全部依赖这些名字与签名):
  - `scanModelConfigs(installDir: string) -> Array<{ id: string, path: string, name: string, ctx: string }>` — 扫 `installDir` 下 `strata-*.json`;`id` = 文件名去 `strata-` 前缀去 `.json` 后缀;`name` = JSON `model_name` 字段,缺失/坏 JSON 时回退 `id`;`ctx` = `args` 数组中 `--max-context` 后一个数字 ÷1024 取整加 `k`(如 262144 → `256k`),没有则 `''`。坏 JSON、缺 `args` 的文件跳过不抛。按文件名排序返回。
  - `orderedModels(configs, order: string[]) -> Array<同元素>` — order 中存在于 configs 的 id 按 order 顺序在前,configs 里 order 未覆盖的按扫描序追加在尾。
  - `resolveActiveModel(configs, order, selected: string, fallbackPath: string) -> { id: string|null, path: string }` — `selected` 在 configs 中 → `{id:selected, path:该条 path}`;否则 `orderedModels(configs, order)[0]` 存在 → 其 `{id, path}`;否则 `{id: null, path: fallbackPath}`。
  - `launchArgs(which, configPath?)` — 第二参数可选;`'strata'` 且传入 `configPath` 时 `--config` 用它,否则维持现状 `STRATA_CFG`(现有测试 `launchArgs(strata/clash)` 必须继续通过)。
  - module.exports 追加:`scanModelConfigs, orderedModels, resolveActiveModel`。

- [ ] **Step 1: 建 fixtures**

`tests/fixtures/model-configs/` 下放三个文件:
- `strata-good.json`:`{"model_name":"qwen4-35b-a3b-ud-q4_k_xl","args":["--max-context","262144","--kv","int8"],"log":"x.log"}`
- `strata-noargs.json`:`{"model_name":"other-model"}`(无 args → ctx 为 `''`)
- `strata-broken.json`:内容 `{oops`(坏 JSON)
- 再放一个 `notes.txt`(非 strata-*.json,应被忽略)

- [ ] **Step 2: 写失败测试**(追加到 `tests/services.test.js`)

```js
test('scanModelConfigs: 跳过坏 JSON 与非 strata 文件,name/ctx 解析', () => {
  const dir = path.join(__dirname, 'fixtures', 'model-configs');
  const cfgs = services.scanModelConfigs(dir);
  assert.deepStrictEqual(cfgs.map(c => c.id), ['good', 'noargs']);
  assert.strictEqual(cfgs[0].name, 'qwen4-35b-a3b-ud-q4_k_xl');
  assert.strictEqual(cfgs[0].ctx, '256k');
  assert.strictEqual(cfgs[1].ctx, '');
  assert.ok(cfgs[0].path.endsWith('strata-good.json'));
});
test('orderedModels: order 存在的在前按序,新发现追加在尾', () => {
  const cfgs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepStrictEqual(services.orderedModels(cfgs, ['c', 'gone', 'a']).map(x => x.id), ['c', 'a', 'b']);
  assert.deepStrictEqual(services.orderedModels(cfgs, []).map(x => x.id), ['a', 'b', 'c']);
});
test('resolveActiveModel: 选中有效/选中失效/全空回退', () => {
  const cfgs = [{ id: 'a', path: 'pa' }, { id: 'b', path: 'pb' }];
  assert.deepStrictEqual(services.resolveActiveModel(cfgs, ['a', 'b'], 'b', 'fb'), { id: 'b', path: 'pb' });
  assert.deepStrictEqual(services.resolveActiveModel(cfgs, ['b', 'a'], 'gone', 'fb'), { id: 'b', path: 'pb' });
  assert.deepStrictEqual(services.resolveActiveModel(cfgs, [], '', 'fb'), { id: 'a', path: 'pa' });
  assert.deepStrictEqual(services.resolveActiveModel([], [], '', 'fb'), { id: null, path: 'fb' });
});
test('launchArgs(strata, configPath): 第二参数覆盖 --config', () => {
  const r = services.launchArgs('strata', 'C:\\x\\custom.json');
  assert.ok(r.args.includes('C:\\x\\custom.json'));
  assert.ok(!r.args.includes(services.STRATA_CFG));
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `node --test tests/services.test.js`
Expected: 新增 4 个 test FAIL(`services.scanModelConfigs is not a function` 等)

- [ ] **Step 4: 实现**

在 `src/services.js` 实现上述四个函数(fs.readdirSync 包 try/catch,目录不存在返回 `[]`;单文件 JSON.parse 包 try/catch 跳过;ctx 解析在 args 里找 `--max-context` 的下标取下一项 Number)。`launchArgs` 加可选第二参数。exports 追加三个名字。

- [ ] **Step 5: 全量测试通过**

Run: `node --test tests/services.test.js`
Expected: 全部 PASS(含原有 28 个)

- [ ] **Step 6: 提交推送**

```bash
git add src/services.js tests/services.test.js tests/fixtures/model-configs
git commit -m "feat(services): 模型 config 扫描/排序/生效解析纯函数" && git push origin main
```

---

### Task 2: main.js 生命周期与 IPC

**Files:**
- Modify: `src/main.js`
- Test: `tests/services.test.js`(仅补 manager 级重试路径断言)

**Interfaces:**
- Consumes: Task 1 的 `scanModelConfigs / orderedModels / resolveActiveModel / launchArgs(which, configPath)`
- Produces:
  - config 新字段:`modelOrder: []`、`modelSelected: ''`(进 `DEFAULT_CONFIG`)
  - IPC `models:get` → `{ configs: orderedModels(...), order, selected, activeId }`(扫描目录 = `path.dirname(services.STRATA_CFG)`)
  - IPC `models:set` `({order?, selected?})` → 写 `config.modelOrder/modelSelected` + `saveConfig()` → `{ ok: true }`
  - IPC `svc:start`:which==='strata' 时改走 `svcManager.sequence()`(strata→hindsight 级联),其余不变
  - IPC `svc:stop`(strata):先忙检查(busy → `{ok:false,reason:'tasks'}`),不忙再 `dialog.showMessageBox`(标题"停止 Strata",正文"会级联停止 Hindsight,正在生成的对话会中断。",按钮 ["停止","取消"],cancelId 1),取消 → `{ok:false,reason:'canceled'}`,确定 → `svcManager.stop('strata')` → `{ok:true}`;hindsight 分支不变
  - `svcDetail('strata')`:`logPath` 改从 `resolveActiveModel(...).path` 读;`svcDetail('hindsight')` 返回追加 `version`(`/version`)、`bankStats`(对 `/v1/default/banks` 每库并行 fetch `/v1/default/banks/{bank_id}/stats`,失败项为 `{error}`)、`uptime_s`(主进程模块变量 `hsSpawnedByUsAt`:manager spawn hindsight 成功时记录,收养/重启后为 null → `uptime_s: null`)、`sessions`(实现时 `GET /openapi.json` 找含 `sessions` 的 GET 列表路径;找到 → fetch 前 5 条整理为数组;找不到或失败 → `null`,渲染层整块不显示)
  - `app.whenReady` 里删除 `svcManager.sequence().catch(() => { });` 一行(3 秒 refresh 轮询保留)
  - `whenReady` 的启动序列注释同步改写("手动启动:开 Strata 时才级联起 Hindsight")

- [ ] **Step 1: 补 manager 重试路径测试**

```js
test('manager: start("hindsight") 只 spawn hindsight 不碰 strata', async () => {
  const spawned = [];
  let n = 0;
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => refused() }),
    spawn: (file, args) => { spawned.push(String(args).toLowerCase().includes('hindsight') ? 'hindsight' : 'strata'); return { pid: 1, unref() {} }; },
    // sleep 瞬时注入 + 真实 5 分钟 deadline 会空转;第 4 次抛错掐断 ensureUp 轮询
    sleep: async () => { if (++n > 3) throw new Error('loop-cut'); },
  });
  await assert.rejects(() => m.start('hindsight'), /loop-cut/);
  assert.deepStrictEqual(spawned, ['hindsight']);
});
```

- [ ] **Step 2: 跑测试**

Run: `node --test tests/services.test.js`
Expected: PASS(此测试不改 services.js 行为,应直接过;若暴露 createManager 缺陷则记录并按 Step 1 备注处理)

- [ ] **Step 3: main.js 改动**

按 Interfaces 表逐项实现:DEFAULT_CONFIG 加两字段;删 whenReady 的 sequence 行;svc:start/svc:stop 改造(确认框用 `dialog.showMessageBox`,与现有"更新 Strata"确认同款写法,`browserWindow` 作 parent);models:get/set 两个 handle;svcDetail 两处扩展;`hsSpawnedByUsAt` 记录点——在 `svcManager` 的 spawn 回调里判断 which==='hindsight' 时置 `Date.now()`(services.createManager 无 per-which spawn 钩子,可在 main.js 包一层 spawn 注入:`services.createManager({ ..., spawn: (f, a, o) => { const r = cpSpawn(f, a, o); if (String(a).includes('hindsight')) hsSpawnedByUsAt = Date.now(); return r; } })`——以 main.js 现有 defaultSpawn 行为等价为准,不确定就只在 `start('hindsight')` 成功后记录)。

- [ ] **Step 4: 全量测试 + 语法检查**

Run: `node --test tests/ && node -c src/main.js 2>/dev/null || node --check src/main.js`
Expected: 全部 PASS,`node --check src/main.js` 无输出

- [ ] **Step 5: 提交推送**

```bash
git add src/main.js tests/services.test.js
git commit -m "feat(main): 手动启动序列+停止确认框+models IPC+hindsight 详情扩展" && git push origin main
```

---

### Task 3: preload + 侧边栏两行(开关/状态/重试)

**Files:**
- Modify: `src/preload.js`、`src/renderer/app.js`、`src/renderer/style.css`

**Interfaces:**
- Consumes: Task 2 的 IPC(`svc:start`/`svc:stop` 新返回形态 `{ok, reason}`;reason ∈ 'tasks'|'canceled'|undefined)
- Produces:
  - preload 追加:`modelsGet: () => ipcRenderer.invoke('models:get')`、`modelsSet: patch => ipcRenderer.invoke('models:set', patch)`
  - app.js:`renderSvcNav` 拆成 **buildSvcNav()**(建两行 DOM 骨架,仅一次)+ **updateSvcRows()**(每次 svc:status 推送只更新点色/文字/开关态/重试可见性);现有轮询回调改调 updateSvcRows
  - 行结构——Strata:`<dot><name><model-btn(svc-model-btn)><switch>`;Hindsight:`<dot><name><retry(svc-retry)><state 文字(svc-state)>`
  - 状态机:模块级 `svcPending = { strata: false }`;点开关开 → pending=true,`api.svcStart('strata')`;点开关关 → `api.svcStop('strata')`,返回 reason==='tasks' → toast"引擎正在生成,稍后再停";'canceled' → 什么都不动;ok → pending=true。pending 期间开关加 `.busy`(禁用);`updateSvcRows` 里 strata 达到目标态(up/stop 后 down)或 error → pending=false
  - Hindsight 行文字规则:Strata 非 up → "跟随 Strata"灰点;hs starting → "启动中…"黄;up → "运行中"绿;strata up 且 hs down/error/unknown → "启动失败"红 + 重试按钮可见;重试点击 → `api.svcStart('hindsight')`
- 样式:`.svc-model-btn`(11px 灰字圆角小按钮,max-width 118px 省略号,.disabled opacity .45 cursor not-allowed)、`.svc-retry`(蓝色小按钮)、`.switch.busy`(opacity .45 + 滑块脉冲动画)——数值照 mockup v2 的 style 块

- [ ] **Step 1: preload 加两个 API**

- [ ] **Step 2: app.js 重写 renderSvcNav 为 build+update 两段**

删掉现有 `renderSvcNav` 的整段 innerHTML 重建;骨架只在首次调用时建(挂 `#svc-nav`),此后轮询只改进 CSS 类与文字。开关点击、模型按钮点击(本 task 先只做禁用态与闪烁,浮窗 Task 4)、重试点击全部在此接好。

- [ ] **Step 3: style.css 加三个类**

- [ ] **Step 4: 手验(开发态)**

`npx electron .` 起开发实例:① 开机 Strata/Hindsight 不再自动起(红点"未启动");② 手动开 Strata → 黄点启动中、开关禁用 → 绿点, Hindsight 跟着变绿;③ 关 Strata → 弹原生确认框,取消不动、确定后双停;④ 引擎生成中点关 → toast 拒绝。

- [ ] **Step 5: 提交推送**

```bash
git add src/preload.js src/renderer/app.js src/renderer/style.css
git commit -m "feat(ui): 侧边栏服务行改滑动开关+Hindsight 状态/重试" && git push origin main
```

---

### Task 4: 模型选择浮窗

**Files:**
- Modify: `src/renderer/app.js`、`src/renderer/style.css`

**Interfaces:**
- Consumes: Task 3 的 `api.modelsGet/modelsSet`;Task 1 语义(生效模型 = selected 或第一名)
- Produces:
  - app.js:`modelPop = { open: false, cache: null }`;模型按钮点击:Strata up/starting → 按钮闪一下(CSS class `.flash` 300ms)不展开;否则切换 `modelPop.open` 并渲染浮窗
  - 浮窗 DOM:锚在 Strata 行下方(`.svc-pop`,absolute,侧边栏内),结构 = head("选择模型" + "拖动排序 · 点选生效")+ 列表 + foot(spec 文案)。列表项:`.svc-pop-item`(draggable)含拖柄 ⠿、主行 `id`、副行 `ctx`(有则显示"ctx 256k")、第一名 `.svc-pop-tag`("默认")、选中 radio(`.selected` 高亮)
  - 交互:dragstart/dragover/drop 重排本地数组 → `api.modelsSet({ order })` → 用返回前重取 `modelsGet` 刷新;点条目 → `api.modelsSet({ selected: id })` → 刷新;点浮窗外关闭;`updateSvcRows` 轮询期间**不重建浮窗 DOM**(只更新按钮禁用态),避免打断拖拽
  - Strata 停止时模型按钮文字 = 生效模型 id(Task 1 orderedModels 第一名或 selected);运行中同样显示但置灰
  - 启动回退警告:`api.svcStart('strata')` 前后若 `modelsGet().activeId` 为 null 且 configs 为空 → toast"未找到模型配置,使用默认"

- [ ] **Step 1: app.js 实现浮窗(按 Interfaces)**

- [ ] **Step 2: style.css 加 `.svc-pop*` 系列(照 mockup v2:白底、`--shadow-popover`、分节线、hover/selected/dragover 态)**

- [ ] **Step 3: 手验**

开发实例:停 Strata → 点模型按钮展开浮窗(当前只有一份 config 也能看到条目)→ 手动往 `E:\Strata\install` 复制一份改名的 `strata-test-two.json`(内容照 good fixture,验完删)看列表变两项 → 拖动排序、点选 → 重启应用后顺序/选中保持(config.json 里 modelOrder/modelSelected 落盘)→ 开 Strata 后按钮变灰点不动。

- [ ] **Step 4: 提交推送**

```bash
git add src/renderer/app.js src/renderer/style.css
git commit -m "feat(ui): Strata 模型选择浮窗(拖动排序+点选+持久化)" && git push origin main
```

---

### Task 5: 面板改造(删按钮 + Hindsight 信息)

**Files:**
- Modify: `src/renderer/app.js`、`src/renderer/style.css`

**Interfaces:**
- Consumes: Task 2 的 `svcDetail('hindsight')` 扩展字段 `version / bankStats / uptime_s / sessions`
- Produces:
  - `strataPanelHTML`:head 里删掉 `data-svc-start` / `data-svc-stop` 两个按钮,其余不动
  - `hindsightPanelHTML`:删按钮;tile 区加 **API 版本**(`d.version.api_version`,取不到显示"—")与**提取队列**(各库 `bankStats[i].pending_operations` / `failed_operations` 求和,任一失败显示"—");记忆库表加列:记忆条数(`fact_count`)、文档(bankStats 的 `total_documents`,缺失回退 banks 接口无则"—")、最近活动(`last_write_at` 相对时间,"x 分钟前/x 小时前/x 天前",复用现有相对时间工具若有,无则内联 8 行小函数);运行时长 tile:`uptime_s` → "x 天 x 小时"/"—";`sessions` 非 null 时渲染"最近会话"小表(会话名/时间),null 时整块不显示
  - 所有新字段缺失优雅降级:不渲染对应块或显示"—",不报错
  - 删按钮后原 `data-svc-start/stop` 的事件绑定代码一并清理(无残留死代码)

- [ ] **Step 1: app.js 改两个 panelHTML 函数 + 清理事件绑定**

- [ ] **Step 2: 手验**

开发实例:Strata 面板无启停按钮、更新区/指标/日志正常;Hindsight 面板显示 API 版本、提取队列、记忆库三新列、运行时长;停 Hindsight(strata 也停)时面板显示"服务未运行"不报错。

- [ ] **Step 3: 提交推送**

```bash
git add src/renderer/app.js src/renderer/style.css
git commit -m "feat(ui): 面板去启停按钮,Hindsight 面板加版本/队列/记忆库详情" && git push origin main
```

---

### Task 6: 全量回归 + 装机验收

**Files:** 无新改动(修 bug 除外)

- [ ] **Step 1: 全量测试**

Run: `node --test tests/`
Expected: 全 PASS

- [ ] **Step 2: 装机**

走脱离脚本重启(约定:`E:\Workstation\05-scripts\cli-desk-restart-detached.ps1`,勿在会话 shell 直接跑):装机后按 Review Focus 六条逐一过——① 开机不自动起引擎、新会话按钮灰;② 手动开 Strata 级联起 Hindsight;③ 关 Strata 确认框/忙拒绝;④ 过渡中连点无效;⑤ 模型浮窗排序/选中/持久化/运行中禁用;⑥ 终端起的 Strata 被收养时开关显示开、模型按钮灰。

- [ ] **Step 3: 验收通过后清理**

删 Task 4 手验用的 `strata-test-two.json` fixture 副本(若还在 `E:\Strata\install`);`.superpowers/brainstorm` 目录加进 `.git/info/exclude`(与 logs/ 同法)。

- [ ] **Step 4: 提交推送(如有收尾改动)**

---

## 规模

6 个 task,前两个是逻辑核心(纯函数+IPC),后四个是 UI;渲染层三个 task 相互独立可并行,但同一文件 `app.js` 串行改为宜。预计一次装机验收收敛。