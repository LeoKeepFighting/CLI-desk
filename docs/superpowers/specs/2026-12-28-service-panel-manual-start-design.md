# 服务面板改造:手动启动 + 滑动开关 + 模型选择浮窗

日期:2026-12-28 · 状态:待批准 · mockup:v2(浏览器已确认)

## 意图与背景

现在 cli-desk 一启动就自动把 Strata + Hindsight 拉起来,引擎常驻烧显存;侧边栏只有"运行中"文字和面板里的启动/停止按钮,粒度粗;多个本地模型时没有任何切换入口。目标:引擎改手动控制、开关化、能在停止状态下选模型、面板信息更全。

## 目标 / 非目标

**目标**
1. 去掉开机自动启动序列;Strata 手动开,开 Strata 级联带起 Hindsight(现有顺序逻辑不变)。
2. 侧边栏 Strata/Hindsight 行的"运行中"文字改为滑动开关(复用现有 `.switch` 组件);状态点保留。
3. Strata 行开关左边加模型按钮,展开浮窗:模型列表可拖动排序、可点选;引擎运行中禁止展开。
4. Strata/Hindsight 面板内取消启动/停止按钮(更新区保留);Hindsight 面板加信息。

**非目标**
- 不做运行中热切模型(Strata 单模型服务,换模型必须重起)。
- 不做 Hindsight 独立开关(纯下游,跟随 Strata)。
- 不做 Hindsight 自动重试(失败一次交给人看日志)。
- 不动托盘语义:退出 CLI-desk 仍停引擎(级联),重启 CLI-desk 仍收养。
- 不动门禁语义:Strata/Hindsight 没就绪照样拦新会话(现在就这样,手动启动后开机到点启动之间按钮是灰的,属预期)。

## 已定决策(与用户确认)

- 模型语义选 **B:顺序与选中分开**——可明确选中某个模型,未选中时默认用第一名;拖动只改顺序不改选中。
- Hindsight **不保留开关**,降为"状态显示 + 失败时重试按钮"。
- Strata 起了 Hindsight 没起来:行内红点"启动失败"+ 重试按钮,单独重拉 Hindsight 不动 Strata;门禁照旧拦住新会话。
- 防误触三层:过渡中(starting/stopping)开关禁用;点"关"弹确认框(会级联停 Hindsight、打断生成);忙检查保留(`/metrics` 生成中或排队 → 拒绝停,toast 提示)。连点由"过渡中禁用"天然去抖。
- 服务栏位置不变(项目列表上方)。

## 方案

### 1. 主进程:启动序列改手动(`src/main.js`、`src/services.js`)

- 删掉 `app.whenReady` 里的 `svcManager.sequence()` 调用(main.js:1712 附近);3 秒状态轮询保留。
- `svc:start`(strata)改为走 `sequence()`(=strata ensureUp → hindsight ensureUp,收养逻辑天然在里面)。hindsight 的 `svc:start` IPC 保留但渲染层不再有入口(除重试外)。
- 新增重试路径:IPC `svc:retryHindsight` → `svcManager.ensureUp('hindsight')`(仅当 Strata 已 up 时渲染层才显示按钮;主进程不强制,ensureUp 幂等)。
- `stop('strata')` 级联停 Hindsight:已有,不动。
- 终端起的 Strata 被探测收养:已有,不动。收养时开关显示开、模型按钮同样禁用。

### 2. 模型配置(`src/services.js` + `src/main.js`)

- 模型列表来源:扫 `E:\Strata\install\strata-*.json`,每份 run config 解析出 `{ id(文件名去前后缀), name(model_name), quant(model_name 里的量化段,取不到就显示 id), ctx(args 里 --max-context,换算 k) }`。目录不存在/空 → 浮窗显示"未找到模型配置"。
- 持久化:userData `config.json`(现有 `saveConfig` 机制)加两个字段:`modelOrder`(id 数组)、`modelSelected`(id 或 null)。渲染顺序 = modelOrder 中存在的 id 按序 + 新发现的 config 追加在尾;选中缺失/为 null → 生效模型 = 第一名。
- `launchArgs('strata')` 的 `--config` 从硬编码 `STRATA_CFG` 改为"生效模型的 config 路径"(启动时读持久化状态计算);`STRATA_CFG` 常量保留为兜底(生效 config 文件不存在时回退,并 toast 警告)。
- `svcDetail('strata')` 里读日志路径同样跟随生效 config。
- Strata 面板头部的模型名继续用 `/metrics` 自报值(真实反映在跑的模型,不是选中值)。

### 3. 侧边栏 UI(`src/renderer/app.js`、`index.html`、`style.css`)

- `renderSvcNav` 重做两行:
  - Strata 行:`状态点 · 名称 · [模型按钮] · [开关]`。模型按钮显示生效模型的 quant 短名 + ▾;运行中(含 starting)加 `.disabled`(灰、not-allowed、tooltip"引擎运行中——停止后才能换模型",点击闪烁提示);停止时点击展开浮窗。
  - Hindsight 行:`状态点 · 名称 · [重试](条件显示) · 状态文字`。文字:Strata 停 → "跟随 Strata"(灰点);Strata 起 + hs starting → "启动中…"(黄);up → "运行中"(绿);down/error/unknown 且 Strata up → "启动失败"(红)+ 重试按钮。
- 开关交互:开 → 立即切 starting 态(开关禁用、点变黄),后台 `svc:start`;关 → 弹确认(见下)后切 stopping 态,后台 `svc:stop`;状态以 3 秒轮询推回为准,本地不做乐观翻转(避免探测滞后造成闪烁)。
- 确认框:主进程 `dialog.showMessageBox`(与现有"更新 Strata"确认同款),文案"停止 Strata?会级联停止 Hindsight,正在生成的对话会中断"。**忙检查先行**(审查后定稿):busy 时直接 toast"引擎正在生成,稍后再停",不弹无法执行的框;不忙才弹确认框,取消 → 什么都不动。
- 模型浮窗:锚在 Strata 行下方(侧边栏内,`position:absolute`),clash panel 同风格(白底、圆角、`--shadow-popover`、分节线)。列表项:拖柄 ⠿ + 名称/quant·ctx + 第一名"默认"标签 + 选中 radio;HTML5 draggable 实现排序;点条目 = 选中;点外部关闭。排序/选中改动即时写 `modelOrder`/`modelSelected`(IPC 到主进程 saveConfig)。
- 浮窗 foot 文案:"停止状态下修改;下次启动生效。顺序即优先级,未选中时用第一名。"

### 4. 面板改造(`src/renderer/app.js`)

- `strataPanelHTML` / `hindsightPanelHTML`:删掉头部的启动/停止两个按钮,其余不动(Strata 更新区、指标网格、请求表、日志尾巴全保留)。
- Hindsight 面板新增(全部优雅降级:字段缺失显示 "—",接口 404 整块不渲染):
  - 概览 tile 加两个:**API 版本**(`/version` → api_version)、**提取队列**(每库 `/v1/default/banks/{id}/stats` 汇总 pending_operations / failed_operations)。
  - 记忆库表加列:记忆条数(`fact_count`)、文档数(stats `total_documents`)、最近活动(`last_write_at`,相对时间)。
  - 最近会话:按 openapi.json 发现 sessions 路径后接入;接不到就整块不显示(非目标级依赖)。
  - 运行时长:API 无 uptime 字段,用 Hindsight 进程启动时间(主进程知道 spawn 时间;收养场景显示"—")。

### 5. 测试(`tests/services.test.js` 已有 node --test 体系)

- 新增:模型 config 扫描解析(含目录缺失/坏 JSON/`--max-context` 缺失)、顺序+选中持久化的生效模型计算(选中缺失→第一名)、`launchArgs('strata')` 用生效 config、级联启动(sequence 顺序)、重试路径只碰 hindsight。
- 渲染层(浮窗拖拽、开关态机)不做单测,装机后手动过一遍 mockup v2 的流程。

## 边界与风险

- **生效 config 被删/改坏**:启动时回退 `STRATA_CFG` 兜底 + 面板 toast;浮窗里该条目消失(扫描时自然过滤)。
- **Strata starting 中点开关**:禁用态挡住;探测超时(5 分钟)→ error 态,开关回弹可再点。
- **Hindsight 起不来的窗口期**:Strata up + hs down 期间门禁拦新会话(gateReady=false),不会半残干活;重试按钮就是出口。
- **多份 config 同 model_name**:列表按 id 区分显示,不去重。
- **config.json 里存了旧 id**:扫描时过滤未知 id,顺序里丢掉即可,不报错。

## 实施者自定

浮窗具体 CSS、拖拽的视觉反馈细节、状态文字的精确措辞、sessions 端点接不接(看 openapi 发现结果)、tile 布局微调。原则:与 clash bar / 现有 `.switch` / `.svc-*` 风格一致,不引入新依赖。

## 规模估计

一个中小型改动:services.js(序列+模型配置解析+launchArgs)、main.js(IPC+确认框+config 字段+svcDetail 扩展)、renderer 三件套(两行 UI+浮窗+面板删按钮/加信息)、测试。预计一次装机验收。