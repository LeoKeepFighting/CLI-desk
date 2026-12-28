# cli-desk 性能基线与复测手册

设计:`docs/superpowers/specs/2026-12-28-perf-refactor-design.md` · 计划:`docs/superpowers/plans/2026-12-28-perf-refactor.md`

## 基线(2026-12-28,改前)

### 内存(4 进程 WorkingSet)

| 时点 | main | renderer | gpu-process | utility | 合计 | 备注 |
|---|---|---|---|---|---|---|
| 11:31(装机验收后) | 128 | 145 | 115 | 46 | **434** | 会话活动少 |
| 14:0x(step 2b,旧代码) | 136 | 153 | 116 | 46 | **452** | 本会话活跃,Claude 跑在应用终端里 |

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
2. **CPU**(空闲 30 秒、面板关闭):
   ```powershell
   $a=(Get-Process electron|Measure-Object TotalProcessorTime -Sum).Sum; Start-Sleep 30; $b=(Get-Process electron|Measure-Object TotalProcessorTime -Sum).Sum; "CPU seconds/30s: "+[math]::Round(($b-$a).TotalSeconds,2)
   ```
3. **计数**:渲染层 DevTools console 读 `__perf`;主进程 console 读 `api.perfStats().then(console.log)`(含 termsOpen)。T0/T1 各读一次,差值÷间隔分钟=次/分。

## 改后对照表(Task 8 填写)

| 指标 | 基线 | 改后 | 目标 | 达成 |
|---|---|---|---|---|
| 4 进程 WS 合计 | 434–452 MB(负载浮动) | | ≤370 保底 / 350 冲刺(报告口径,缺口先商量) | |
| renderer WS(记 termsOpen) | 145–153 MB | | 主要靠 scrollback 3000+重绘削减 | |
| svc:status 广播/分 | 20 | | 稳态趋零 | |
| 周期任务合计/分(面板关) | ~33 渲染层 + 41 主进程 | | ≥50% 降 | |
| CPU 秒/30s(空闲) | | | ≥30% 降 | |
| 收托盘 5 分钟周期计数增量 | (改前无暂停,未测) | | 0 | |

## 改后手动清单(Task 8)

- [ ] strata 开关:关→确认框→开,级联 hindsight
- [ ] 模型浮窗:长按拖动排序+点选生效
- [ ] strata 面板:开等 10 秒版本行仍在(冻结显示)
- [ ] hindsight 面板:失败重试按钮可用
- [ ] 终端打字/滚动正常,回滚 3000 行
- [ ] 切 palette 立即生效(applyState 哈希不吞)
- [ ] 启动即有侧边栏数据(节拍器不改首跑时机)
- [ ] 远程 PWA 抽查不受影响