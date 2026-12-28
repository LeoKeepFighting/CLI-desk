# cli-desk 性能基线与复测手册

设计:`docs/superpowers/specs/2026-12-28-perf-refactor-design.md` · 计划:`docs/superpowers/plans/2026-12-28-perf-refactor.md`

## 基线(2026-12-28,改前)

### 内存(4 进程 WorkingSet)

| 时点 | main | renderer | gpu-process | utility | 合计 | 备注 |
|---|---|---|---|---|---|---|
| 11:31(装机验收后) | 128 | 145 | 115 | 46 | **434** | 会话活动少 |
| 旧代码复测(step 2b,时点未记录) | 136 | 153 | 116 | 46 | **452** | 本会话活跃,Claude 跑在应用终端里;测量点在 11:31 手动重启与 12:03 装机之间 |

- renderer 改前(scrollback=10000 时代):145–153 MB,浮动取决于开着几个终端/会话历史长短;**当时终端数未记录**,改后复测时记 termsOpen 作日后对照基准。
- GPU+utility(161–162 MB)为架构固定项,本次不动。
- 内存读数受应用负载影响明显(同一实例 434↔452),复测口径:重启后、面板关闭、无大会话滚动时读取。

### 稳态周期工作量(代码推导,改前)

| 来源 | 节奏 | 折算/分钟 |
|---|---|---|
| main `svc:status` 广播+托盘重建 | 3s 无条件 | 20 + 20 |
| main `usage:update` 广播 | 60s+watch 防抖 | 1(死通道,零消费者) |
| main `sessions:update` | fs.watch+1.2s 防抖(10s 仅退化分支) | 空闲≈0,活跃按变化 |
| renderer strataMini(/metrics IPC) | 3s | 20 |
| renderer clashMini(Clash REST) | 5s | 12 |
| renderer tree/home | 60s | 1 |
| renderer svcPoll(仅面板开时) | 2s | 30(内含 localVersions→powershell ~1 次/60s 缓存未命中) |
| 全部渲染层定时器 | 收进托盘/最小化后**照跑** | — |

## 测量方法(前后同口径)

1. **内存**:`powershell -NoProfile -File E:\Workstation\01-apps\CLI-desk\scripts\perf-memory.ps1`(按角色列 WS/Priv+合计)
2. **CPU**(空闲 30 秒、面板关闭):`powershell -NoProfile -File E:\Workstation\01-apps\CLI-desk\scripts\perf-cpu.ps1`(注意 PS 5.1 的 Measure-Object -Sum 不吃 TimeSpan,脚本内手动加总 TotalSeconds)
3. **计数**:渲染层 DevTools console 读 `__perf`;主进程 console 读 `api.perfStats().then(console.log)`(含 termsOpen)。T0/T1 各读一次,差值÷间隔分钟=次/分。

## 改后对照(2026-12-28 12:4x 复测,新实例 12:03:46 装机)

| 指标 | 基线 | 改后 | 目标 | 达成 |
|---|---|---|---|---|
| 4 进程 WS 合计 | 434(少活动)/452(会话活跃) | **412**(main 123/renderer 134/gpu 108/utility 46) | ≤370 保底 / 350 冲刺 | **未达**(同口径 -5%~-9%;GPU+utility 154MB 架构固定,main 接近 Node 底线;报告口径如实呈报) |
| renderer WS(termsOpen=1) | 145–153 MB | 134–138 MB | scrollback 3000+重绘削减 | 部分(-11~-15MB;单终端时 scrollback 存量本就小,收益上限有限) |
| svc:status 广播+托盘重建/分 | 20+20 | **0+0**(T0→T1 约 8 分钟零新增;改前应 ~160 次) | 稳态趋零 | ✓ |
| 周期任务/分(面板关) | 渲染层 33 + 主进程 41 | 主进程→0(门控);渲染层 33 照跑但**收托盘全暂停** | ≥50% 降 | ✓(空闲/托盘口径) |
| CPU 秒/30s | **改前无基线**(计划缺口,旧实例已不在) | 16.33(含本会话活动,污染) | ≥30% 降 | 无法严格验证,如实注明 |
| 收托盘 5 分钟计数增量 | (改前无暂停) | **8 分钟托盘,渲染层四项零增量**(增量全部对应可见的 ~2-3 分钟) | 0 | ✓ |

### 计数器原始读数

- T0:`renderer {strataMini:448, clashMini:289, tree:26, svcPoll:0, renderAll:26, applyStateSkips:0}` / `main {svcStatusEmitted:1, trayRebuilds:2, sessionsBroadcasts:24, sessionsNoop:0, svcDetailCalls:0, metricsCalls:448, termsOpen:1}`
- T1(12:40,托盘 8 分钟后):`renderer {strataMini:489, clashMini:316, tree:29, svcPoll:0, renderAll:29, applyStateSkips:0}` / `main {svcStatusEmitted:1, trayRebuilds:2, sessionsBroadcasts:27, sessionsNoop:0, svcDetailCalls:0, metricsCalls:489, termsOpen:1}`
- 解读:svcStatusEmitted 恒 1(首推)→M1 稳态归零;applyStateSkips=0 因主进程 M2 已挡(no-op 到不了渲染层,R3 是双保险);sessionsNoop=0 因会话持续写盘,watch 触发均为真变化。

### 手动清单(用户 2026-12-28 执行,全部通过)

- [x] 模型浮窗:长按拖动排序+点选生效(验收后追加样式改动:对齐 clash 节点风格,2f1d067)
- [x] strata 面板:开等 10 秒版本行仍在(M3 冻结显示)
- [x] hindsight 面板正常
- [x] 终端打字/滚动正常
- [x] palette 切换立即生效(R3 不吞更新)
- [x] 收托盘 5 分钟暂停/恢复补跑(R1)
- [x] 启动即有侧边栏数据(节拍器不改首跑时机)——依据:12:03:46 新实例启动后用户即正常使用,T0 读数 strataMini 已跑 448 次;终审另在代码确认 refreshStrataMini 立即调用保留
- [~] strata 开关往返(用户选择跳过:会重启引擎 ~20s;开关逻辑上轮验收已测,本轮 M1 门控由计数器佐证)
- [~] 远程 PWA 抽查:用户未单独执行;终审确认 diff 未触及远程通道,其数据路径(sessions:update/applyState)已经 palette/终端项验证——无已知影响

## 终审记录(2026-12-28,opus,8514c17..fb27565)

结论:**可合并**(Critical 0 / Important 0)。4 条 Minor:①验收记录缺两项+旧模板残留+时点笔误(本文件,已修)②svcPoll 重入竞态(已修:busy/dirty 守卫)③节拍器单任务抛错隔离(已修:try/catch)④sessions:get 未种 lastStateHash,启动后首轮 pushState 必广播一次(R3 已吸收,无害)——**缓办**,改动主进程启动路径收益为零。
