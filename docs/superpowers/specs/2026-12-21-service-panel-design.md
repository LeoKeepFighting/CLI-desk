# CLI-desk 服务面板设计(Strata + Hindsight 集成)

日期:2026-12-21 · 状态:待批准

## 意图

现在起一次工作要开三个窗口:Strata 一个终端、Hindsight 一个最小化 cmd、CLI-desk 一个。
目标:**CLI-desk 成为唯一入口和唯一窗口**。侧边栏加"服务"分组,Strata / Hindsight
两条栏目;栏目内可启停服务,右侧原生显示状态面板(布局参考 Strata TUI)。
启动顺序改为:CLI-desk 启动 → 拉起 Strata → Strata 就绪后自动拉起 Hindsight →
两者都就绪前,新建/恢复会话等操作灰色禁用。

## 目标

1. **侧边栏"服务"分组**:Strata、Hindsight 两条,带状态点(绿=健康 / 黄=启动中 /
   红=停止或出错);点击切换右侧面板。
2. **Strata 面板**:原生仪表盘,数据来自 `GET /metrics` + `/health` + `/status`,
   照 Strata TUI 布局:状态瓦片(速度 tok/s、GPU 利用率、显存、温度、功耗、RAM、
   磁盘)、context fill、VRAM 专家数、engine/model 状态行、最近请求表
   (时间/状态/prompt/reused/output/tok/s/时长)。
3. **Hindsight 面板**:`GET /health`(数据库连接、连接池占用)+ 记忆库概览 + 日志尾。
4. **启停按钮**:启动 = CLI-desk 以隐藏子进程 spawn;停止 = 按端口找 PID,
   `taskkill /PID <pid> /T /F`。
5. **启动序列**:app ready → 查 8080;没在跑就 spawn Strata
   (`current\python\python.exe current\serve\server.py --engine strata --config
   E:\Strata\install\strata-qwen4-35b-a3b-ud-q4_k_xl.json --port 8080`,**去掉 --open**),
   轮询 `/health` 直到 `loaded=true`(超时 5 分钟 → 错误态 + 重试按钮);就绪后 spawn
   Hindsight(`hindsight-api.exe` + env.bat 的环境变量),轮询 `/health` 直到
   `healthy`;然后解除门禁。Strata 已在跑则直接进 Hindsight 步骤;两个都在跑则立即解除。
6. **门禁**:两服务未都健康前,"新建项目/新建会话/恢复会话"等灰色禁用,并提示原因;
   **已在跑的会话终端不动**,只禁新建和恢复。
7. **停止级联**:在 Strata 栏目停止引擎 → 自动停止 Hindsight。反向不级联
   (单停 Hindsight 不影响 Strata)。
8. **停止守卫**:停止任一引擎(面板停止按钮、级联)前,必须确认**没有任何打开的
   会话终端**;有则阻止并提示"N 个会话正在运行,请先关闭会话",服务不动。
   理由:打开的会话随时可能跑任务,停引擎会让任务执行失败。
9. **关闭按钮**:点 X → 若 Strata 在跑,弹 dialog [取消 | 停止引擎并关闭](默认取消);
   有会话在跑时,弹窗文案注明"N 个会话正在运行,关闭应用会中断它们"(此路径不受
   守卫阻挡——会话随应用一起关,守卫在关闭路径上是伪命题,知情选择即可)。
   选"停止引擎并关闭"→ 停 Strata(级联 Hindsight)后退出;选取消则不关。
   若 Strata 已停 → 直接关闭(此时若 Hindsight 还活着,一并停掉,不留孤儿)。

## 非目标

- 不嵌 Strata 真 TUI、不做"打开 TUI"按钮(方案 B/C 已否决)。
- 不做优雅停机(两服务都无 stop API;强杀见约束)。
- 不管理这两个服务之外的进程。

## 约束

- **Strata 必须先于 Hindsight**:Hindsight 拿 Strata 当提取模型(env.bat 的
  `HINDSIGHT_API_LLM_BASE_URL=http://127.0.0.1:8080/v1`)。
- Strata 模型加载要一两分钟以上 → 启动期间黄色"启动中"态;门禁不阻塞 CLI-desk 自身启动。
- 停止只能按端口 PID 强杀。Strata 是无状态推理,强杀安全(对话缓存落盘);
  Hindsight 的嵌入式 pg0 是 WAL 崩溃可恢复的,个人工具场景可接受。
- Strata 可能被用户从 Strata 应用外部启动;CLI-desk 只按端口探测"收养",
  不假设进程是自己 spawn 的。
- 所有窗口隐藏:spawn 用 `windowsHide: true` + `detached` + stdio ignore。
  日志:Strata 走 config json 的 `log` 路径,Hindsight 走 `logs/server.log`。

## 方案(已选 A)

- **A 原生面板(选)**:状态来自服务自己的 HTTP API,UI 与现有界面同风格,启停可控。
- **B 嵌真 TUI 进终端标签页(否)**:Hindsight 无 TUI、形态不统一;TUI 停止是键盘
  交互;服务生命周期绑在标签页上。
- **C A + "打开 TUI"按钮(否)**:/metrics 已覆盖 TUI 全部数据,按钮多余。

## 我的决定(可否决)

- 就绪判定:Strata = `/health` 的 `loaded=true`;Hindsight = `/health` 的 `status=healthy`。
- 轮询:面板关着时每 3s 只查 health(供状态点和门禁);面板打开时每 2s 查
  metrics+status( Strata)/ health+banks(Hindsight)。
- 门禁条件 = 两服务都健康(级联规则下等价于"Hindsight 就绪")。
- 守卫口径:"打开的会话终端" = 主进程 terms 表里还活着的 pty;不区分忙闲,
  只要开着就挡(保守,符合"必须检查没有任何任务")。
- 守卫同样应用于 Hindsight 自己的停止按钮(理由:任务中途停掉记忆服务,
  MCP 调用失败,同样造成任务失败)。
- **探针 fail-open**:健康探测只有"连接被拒"才算确定 down;超时/解析错误等
  歧义情况按"在跑"处理(面板标红点排错)。门禁宁可让用户点进去报错,
  也不误锁入口。理由:新集成出任何问题都不能比旧方案更难用。
- 两个面板各加一个日志尾(Strata 用 config json 的 log 路径,Hindsight 用 server.log),
  方便排错。
- 启动失败不自动无限重试,面板上给手动"重试"按钮。
- `start-clidesk.vbs` 删掉 hindsight 那行,只保留启动 CLI-desk 本身
  (vbs 仍是入口,但不再预起任何服务)。

## 留给实现者

- DOM/CSS 具体布局,跟随现有 style.css 风格。
- 代码切分建议:主进程新增 `src/services.js`(spawn/kill/健康轮询/启动序列),
  IPC:`svc:status` / `svc:start` / `svc:stop` + 主进程推送 `svc:event`;
  渲染层 `app.js` 加侧边栏分组和两个面板视图。
- netstat 解析 PID、taskkill 调用细节。