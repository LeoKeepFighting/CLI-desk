# 计划:服务面板三修复 + Clash 管理扩展

分支 `svc-fixes-clash-ui`,基于 main(3921016)。用户已确认方向(2026-12-21 会话):

## 背景事实(已调查)

- **Hindsight 窗口**:CLI-desk(22:50:48 启动)的启动序列在 22:51:25 拉起 hindsight
  (`cmd /c call env.bat && .venv\Scripts\hindsight-api.exe >> logs\server.log 2>&1`),
  同一秒出现 WindowsTerminal 窗口(pid 12164,标题 `.venv\Scripts\hindsight-api.exe`)。
  独立 node 脚本用相同 spawn 参数(detached+windowsHide+stdio ignore)复现不出窗口
  → electron 环境下 cmd.exe 控制台被 WT 默认终端接管。
  **修法**:改用 `.venv\Scripts\pythonw.exe`(GUI 子系统,永远不建控制台)+
  `-c "from hindsight_api.main import main; main()"`(入口点来自
  hindsight_api-1.3.3.dist-info/entry_points.txt:`hindsight-api = hindsight_api.main:main`),
  env.bat 的变量在 spawn 时解析注入,日志用 fs 打开的 fd 作 stdio[1]/[2](保持 >> server.log 语义)。
- **停止守卫**:`terms.size > 0` 硬阻止(main.js:306)数的是开着的会话终端;
  用户就是用 CLI-desk 会话聊天,永远 ≥1 → 按钮永远失效。
  **修法(用户选"智能检测")**:仅当 ① Strata `/metrics` `live.state !== 'idle'`(实测生成中为
  `"generating"`,空闲为 `"idle"`)或 `live.queued > 0`,或 ② 任一终端 30 秒内有输出
  → 阻止并提示;否则放行(空闲会话不受影响)。
- **Clash 管理**:Verge 关闭了 TCP 控制口(9097 拒连),走命名管道
  `\\.\pipe\verge-mihomo-sidecar-release-<hash>`(运行时扫描 `\\.\pipe\` 发现)。
  实测管道 HTTP API:GET /configs 200(mode=rule)、GET /proxies 200(365 个,含 Selector 组)、
  GET /connections 200。无需 secret。
  **范围(用户选"再加连接/流量面板")**:节点切换(PUT /proxies/{group} {now})、
  模式切换(PUT /configs {mode})、连接列表+流量(/connections 轮询,速率用 downloadTotal 差分)。
  **不做**:订阅切换、系统代理开关(Verge 应用层功能,mihomo API 管不到)。
  **红线**:不碰 verge.yaml。

## 任务

### Task A:hindsight 隐藏启动 ✅
- [x] RED:tests/services.test.js — `parseEnvBat` 解析 `set K=V`(含引号/rem 注释);
      `launchArgs('hindsight')` 返回 pythonw.exe + `-c` 入口 + cwd=HINDSIGHT_DIR +
      env 含 HINDSIGHT_API_PORT=8888 + stdio 为 [ignore, fd, fd] 形态
- [x] GREEN:services.js — `parseEnvBat(file)`;launchArgs 改对象形态
      `{file,args,opts}`(strata 同步改);hindsight 分支用 pythonw + 解析的 env +
      日志 fd(stdio);ensureUp 适配新形态
      注:日志 fd 被旧式 cmd `>>` 占用时会 EBUSY → 回退 'ignore'(服务照常起,仅丢日志)
- [x] 验证:杀掉现有 hindsight 链 → 自检启动 app(序列自动重拉 hindsight)→
      确认无 WT 窗口 + /health 恢复 healthy(实测 ~5s healthy,server.log 正常写入)

### Task B:停止守卫智能检测 ✅
- [x] RED:tests — `isStrataBusy(metrics)`(state generating/queued>0 → true;idle/null → false);
      `termActive(lastOut, now, windowMs)`
- [x] GREEN:services.js 加两个纯函数;main.js — term 记录 `lastOut`(onData 更新);
      svc:stop 改为 `busy = termActive || await strataBusy()`(fetch /metrics,2.5s 超时,失败→false);
      返回 `{ok:false, reason:'tasks', count}`;app.js toast 文案区分 'tasks'
- [x] 关闭弹窗(X 按钮)语义不变(关 app 本来就结束会话)

### Task C:Clash 面板扩展(节点/模式/连接/流量)✅
- [x] RED:tests/clash-api.test.js — 假 connector:HTTP 帧组装/解析、管道名发现正则、
      超时、错误透传、chunked 解码
- [x] GREEN:src/clash-api.js — `findPipe()`(扫 \\.\pipe\ 匹配 verge-mihomo-sidecar,
      返回完整路径)、`createClashApi({connector,pipeFinder,timeoutMs})` →
      `request(method,path,body)`;main.js IPC `clash:api`;preload `clashApi`;
      app.js clash 面板 v2:模式三按钮(规则/全局/直连)、代理组+节点 chips(当前高亮、
      点击切换、搜索过滤)、连接表+上传/下载速率(2s 轮询;搜索框聚焦时跳过整板重渲)
      实测坑:① findPipe 须返回 `\\.\pipe\<name>` 完整路径;② mihomo /proxies 的
      chunk 声明尺寸与实际字节不符(声明 0x2417 实到 8345)→ JSON 解析失败时
      兜底截取首个 { 到最后一个 }
- [x] 验证:GET 全通(12 组/25 代理);模式 rule→global→rule 往返成功;未切节点

## 验证与收尾
- node --test tests/ 全绿;自检 probe;用户重启 CLI-desk 实测三件事
- 合并回 main(用户上次选择合并,这次仍询问)

## 不做
- 订阅切换、系统代理开关(超出 mihomo API 能力,需改 verge.yaml/注册表,有冲突风险)
- verge.yaml 一律不碰