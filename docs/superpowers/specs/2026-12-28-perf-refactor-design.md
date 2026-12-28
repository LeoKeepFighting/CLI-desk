# cli-desk 性能重构设计(A 方案:定点拆热点)

日期:2026-12-28 · 状态:待builder审查 · 前置:用户验收功能后提出"内存降50%、速度快10倍",经数据校准后用户选定 A 方案("你看着来"授权定目标)

## 意图与背景

功能已验收满意,诉求转为"变轻":常驻内存和后台周期性开销。用户原话目标(内存-50%、速度10倍)经实测校准——50% 总量不可能(GPU+utility 进程 161MB 是架构底线),10 倍整体不存在;重定为下文可测目标,用户已认可 A 方案。

## 基线(2026-12-28 实测,验收前同口径复测)

**内存**(4 进程 WorkingSet 合计 **434 MB**):
- main 128 MB(terms buf 有界环形+定时排空,scanner 有解析缓存——接近底线,无大肉)
- renderer 145 MB(**xterm scrollback 10000 行/终端是首要嫌疑**,外加 DOM/缓存)
- gpu-process 115 MB、utility 46 MB(架构固定,不动)

**周期性工作清单**(逐项读代码核实;更正:先前口头说的"每 3s netstat"不实——netstat 仅点停止时按需调用):
- main:refresh 3s(3 个轻量 HTTP/TCP 探针,便宜)→ **onEvent 每 3s 全量 send + rebuildTrayMenu + 渲染层重绘**;sessions:update 正常路径=fs.watch+1.2s 防抖广播(fs.watch 本机实测正常),**10s 定时器只是 fs.watch 抛错时的退化分支**——空闲稳态广播已稀疏,浪费主要在活跃期的无变化事件;usage 60s 广播+fs.watch 300ms 防抖——**整条通道零渲染层调用点,纯死代码**(审查发现,已抽查证实)
- renderer:strataMini 3s(/metrics)、clashMini 5s(Clash REST)、tree 60s(全量 DOM 重建)、**svcPoll 2s(仅面板打开时;内含 localVersions→缓存过期起 powershell.exe,~1 次/60s,单次 ~50MB/几百 ms)**
- 4 个渲染层 setInterval 互不同步;**窗口隐藏(进托盘)时全部照跑**

## 目标(可测、可验收)

1. **稳态周期工作量降 ≥50%**:定时任务触发次数/分、IPC 广播次数、托盘重建次数,用内建计数(perf tick 仪表)测。主要贡献=M1(svc:status 20 次/分+托盘重建 20 次/分→趋零)、M3(powershell 移出轮询)、M4(usage 60s 死通道清除)。
2. **内存**:4 进程 WS 合计 434 → **≤370 MB(-15%)保底,≤350 MB(-19%)冲刺**。R2 前先实测 scrollback 占 renderer 的实际比例(改前改后各测一次);若缺口大,**先与用户商量再加杠杆,不擅自扩 scope**。
3. **稳态 CPU**(typeperf 30s 采样,空闲+面板关闭口径)降 ≥30%。
4. **手感只许变快**:会话切换/树刷新/面板打开,改前改后各测一轮;164 项测试全过 + 手动清单(开关/浮窗/面板/终端打字)。

**非目标**:不动 GPU/utility 进程;不换架构;不改任何可见行为——**唯一例外:终端 scrollback 10000→3000 行**(更早的回滚内容截断,用户已授权"看着来")。

## 方案选择

- **A. 定点拆热点(用户选定)**:上表逐项拆,每项前后对比数字。
- B. 换 Tauri 重写:8160 行 + node-pty/xterm 深集成,成本远超收益。毙。
- C. 激进版冲 -50%:需动 GPU/速览架构;161MB 固定项决定总量 -50% 数学上不可达,风险大收益虚。毙。

## 改动清单

**主进程**
- M1 `services.js`:refresh 的 onEvent **只在变化时触发**——比较键=**被实际消费的稳定语义字段**:strata/hindsight/clash 各自 state、gateReady、gateReason。(审查裁决:原"全字段 stringify"不成立——`since` 每次探针成功无条件更新(services.js:274),hindsight health 含 db_acquire_ms 等随活动抖动的池遥测,全字段比较在稳态永远不等;且 pid/since/health 全仓库零消费者。)3s 探针照跑(便宜),砍的是每 3s 的 send+渲染层重绘+托盘重建链→趋零。
- M2 `main.js`:rebuildTrayMenu 随 M1 只在变化时走;`sessions:update` 的**两个 send 点**(watch 1.2s 防抖+fs.watch 失败退化 10s 定时器)都过同一个**全量 buildState 序列化哈希指纹**——没变不广播;渲染层 applyState 不再对 no-op 事件全量 renderAll。(指纹取全量哈希而非选字段:防主题/项目/配置变化被吞,KB 级成本可忽略——实施者自定项,采审查建议。)
- M3 `svcDetail('strata')` 增加 `withVersions` 参数;`localVersions()`(powershell 源头)**移出 2s 轮询路径**——渲染层打开面板时带参数拉一次,面板内不再刷新版本号(重开面板重取,陈旧可接受)。注意:svcPoll 每 2s 整板 innerHTML 重绘,渲染层须把 versions 缓存并合并进后续每轮渲染——版本号是**冻结显示,不是消失**。
- M4 死额度通道移除(审查发现,已抽查证实):`usage:update`/`usage:get`/`usage:enable`/`onUsageUpdate` 在渲染层**零调用点**(侧边栏"额度"勾选框是 strataMini 的另一数据源)。移除 main.js `watchUsage`+60s 广播+两个 handler、preload 三个绑定。纯死代码,git 历史可找回。

**渲染层**
- R1 `app.js`:**统一节拍器**——单个 `setInterval(1s)` 驱动全部周期任务(各自到期才跑);渲染层共 4 个周期定时器(strataMini 3s/tree 60s/svcPoll 2s 条件式/clashMini 5s;初稿误计 5,把主进程 usage 60s 算了进来)。`visibilitychange` 为 hidden(窗口收进托盘/最小化)时**全部暂停**,恢复 visible 立即补跑一轮。pty 数据流不经过节拍器,终端输出不丢。
- R2 `app.js`:xterm `scrollback: 10000 → 3000`。
- R3 `app.js`:applyState/renderTree 与 M2 双保险——指纹相同跳过 DOM 重建。

**测量设施**
- P1 仓库内新增 `scripts/perf-memory.ps1`(99-temp/mem-probe.ps1 转正:按角色列 WS/Priv+合计)与 `scripts/perf-baseline.md`(操作手册:typeperf CPU 采样命令、tick 计数读取方式、改前改后对照表模板)。
- P2 main/renderer 各加一个轻量 tick 计数器(每次周期任务/广播/托盘重建 +1),经 IPC `perf:stats` 暴露;只在测量时用,无常驻开销。

## 边界与风险

- M1 比较键只取被消费字段:将来若有新消费者要读 pid/since/health,须同步把字段加进比较键(实现时在代码里注释说明,防静默吞变化)。
- R1 暂停口径:只停**周期轮询**,不停 pty 数据、不停事件驱动 IPC;远程 PWA 走主进程 sidecar 不受影响;托盘菜单在主进程,隐藏期间状态仍更新。
- R2 scrollback 截断:3000 行仍远超一般回看需要;不做配置项(YAGNI)。
- M3 版本号在面板打开期间冻结:更新 Strata 后面板重开即刷新,可接受。
- 节拍器重构是 4 处 setInterval 的合并,注意保留各任务首次延迟语义(首跑不推迟)。

## 实施者自定

指纹算法具体字段、tick 驱动器数据结构、计数器粒度、perf 脚本输出格式。原则:测量设施本身开销可忽略,不引入新依赖。

## 规模

中型改动:主进程 4 处(M1-M4)、渲染层 3 处(R1-R3)、测量设施 2 件;一次装机验收 + 同口径复测报告收尾。