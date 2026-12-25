# cli-desk 远程访问（手机远控）— 设计

日期：2026-12-25 · 状态：定稿待批（builder check 完成；用户 2026-12-25 拍板：砍审批、项目选择器进目标、会话列表最小保真）

## 背景与为什么

- 用户日常在 PC 上用 cli-desk（Electron 桌面壳）驱动 Claude Code 干活；希望人在外面时能用 iPhone **看进度、打字回复、开新会话派新任务**（原含"审批权限提示"，2026-12-25 拍板砍掉，见非目标）。
- 真正干活始终在 cli-desk；手机只是远程 view + 输入器，不是第二工作台（用户原话："主要是 A 和 B，真正干活还是用 cli-desk"）。
- 访问形态：**局域网为主**（家里/公司同一网络），**浏览器访问**（PWA，不做原生 App），**不要微信**推送。
- 现成方案调研结论（2026-12-25）：同方向产品已有多件（tarobird ⭐909 AGPL、9remote ⭐324 Apache-2.0、handmux ⭐172 AGPL、CloudCLI ⭐15.1k AGPL、Happier ⭐2.9k MIT），但**没有一个能直接对接 cli-desk**——它们都自管会话（自己 spawn CLI、自己的 PTY/tmux 管理），而本设计的核心是远控 **cli-desk 自己的会话系统**（terms 状态机、scrollback、TUI 注入通道、建会话能力），这部分逻辑在 cli-desk 代码内，无法外包。故自建 sidecar，借鉴模式不搬代码。

## 目标 / 非目标 / 反目标

**目标**

1. **看进度**：cli-desk 现有终端会话镜像到手机浏览器——PTY 字节流经 WS 推送，xterm.js 渲染；连接时回放（sidecar 新建的字节环形缓冲，见架构草图）。
2. **打字回复**：手机输入经 cli-desk 现有 TUI 注入通道写入现有会话（自动续接功能已验证此通道；分 chunk 写入红线适用）。
3. **开新会话**：sidecar 提供端点新建终端会话并注入初始 prompt；工作目录由手机选择——新增 `GET /api/projects`（项目列表，`scanner.js` 数据已有），手机先选项目再建会话（用户已拍板）。

**非目标**（用户已拍板砍掉）

- 不做微信推送（替代：PWA 应用内角标）。
- 不做 diff 审查。
- **不做审批**（2026-12-25 拍板砍掉）：cli-desk 默认以 `--dangerously-skip-permissions` 启动（`src/main.js:33`，用户实际配置同），权限确认框根本不出现，审批按钮无物可批。将来若去掉该参数再议。
- 不做公网穿透 / 中继服务器（局域网为主；远程访问是将来演进议题，参考 Happier relay 模式但一期不做）。
- 不做原生 iOS App（PWA 即可）。
- 不动桌面端主工作流：cli-desk 现有行为零变化。

**反目标**（技术上可行但做了就是失败）

- 手机侧做成"缩水版第二 IDE"（文件树、编辑器、桌面流媒体——超出看/回/批/开范围）。
- sidecar 绑定 0.0.0.0 暴露公网（只绑局域网地址 + token）。

## 约束

- **安全**：sidecar 只绑局域网地址；随机 token 鉴权；从 cli-desk 出二维码，手机扫一次即配对（token 存 PWA localStorage）。
- **token 持久化**（已定）：token 生成一次写入 cli-desk 配置，跨重启稳定——手机重启 cli-desk 后无需重新扫码；仅显式操作才重新生成。
- **WS 依赖**（已定）：项目现无 WS 服务端依赖（Node 也无内置 WS server），引入 MIT 的 `ws` 包；不手搓 RFC6455。
- **TUI 注入红线**：消息与回车必须分两次 chunk 写入（同 chunk 的 \r 会被粘贴逻辑吞掉不提交）——已有教训在案。
- **许可证**：AGPL 代码（tarobird / handmux / CloudCLI）一律不得混入 cli-desk；Apache-2.0（9remote）/ MIT（Happier、xterm.js）可借鉴，须保留归属。
- **技术栈**：Electron 45 CommonJS；主进程内新增 sidecar 模块；测试 `node --test tests/`（基线 105 全绿）；smoke 脚本模式照旧。
- **运维**：cli-desk 重启只走 `05-scripts\cli-desk-restart-detached.ps1`（WMI 脱离），且仅用户触发；产物全 E 盘。

## 方案对比（已拍板）

**A. 自建 sidecar + PWA（选定）**
cli-desk 主进程内起小型 HTTP/WS 服务（局域网绑定 + 随机 token + 二维码配对）；手机浏览器开 PWA：xterm.js 渲染会话字节流 + 会话列表 + 输入框 + 新建会话按钮。

- 优点：直接复用 cli-desk 现有会话系统、注入通道、建会话能力；代码量小（一期周末规模）；协议完全自控；许可证干净。
- 代价：仅局域网可用；sidecar 协议自维护。

**B. 直接装现成产品（CloudCLI / tarobird / 9remote / handmux）** — 否决
- tarobird / handmux / CloudCLI 均 AGPL：代码不得混入，sidecar 式集成也改变不了产品形态；CloudCLI 本机 npx 安装两次卡死（原生依赖预编译下载停滞）。
- 9remote 许可证干净（Apache-2.0）但是"全工作站"产品（桌面流 / 文件浏览器 / 模拟器），过重，且自管会话而非对接 cli-desk。
- 共同死穴：它们管理**自己 spawn 的会话**，接不进 cli-desk 的 terms 状态机与注入通道。

**C. 通用终端隧道（ttyd / SSH / VS Code Tunnel）** — 否决
只暴露裸终端，接不进 cli-desk 的会话管理、注入、审批语义；配对流程与手机体验都差。

**D. Happier 式 relay + E2E 加密** — 一期否决，留作演进
对"局域网为主"的需求是过度设计；将来若要公网访问，按此方向加中继层。

## 同步语义（已与用户确认）

手机与桌面是**同一会话数据源的两个 view**：

- **内容同步**：终端字节流是唯一数据源，两边看到完全相同的内容。
- **视口独立**：各自滚动、各自光标位置，互不干扰。
- **输入共享**：任何一边打字都进入同一会话（等价于同一终端接了两块键盘）。

## 架构草图（一期）

```
iPhone Safari（PWA）
   │  HTTP + WS（局域网地址，token 鉴权）
   ▼
cli-desk 主进程
   ├─ remote sidecar（新模块，如 src/remote.js）
   │    ├─ GET  /api/sessions          会话列表（termId/cwd/最近输出/活跃态）
   │    ├─ GET  /api/projects          项目列表（新建会话时选工作目录）
   │    ├─ GET  /api/scrollback/:id    连接时回放（或经 WS 首帧）
   │    ├─ WS   /api/sessions/:id      字节流双向：下行输出 / 上行输入
   │    └─ POST /api/sessions          新建会话（cwd 必选）+ 注入初始 prompt
   ├─ terms 状态机（现有）── PTY 字节流
   │    ⚠ 主进程现无 scrollback（仅 16ms 合并缓冲 + 2KB 哨兵环；渲染进程 xterm 的
   │      10000 行回滚在另一进程，回放用不上）→ 回放缓冲由 sidecar 新建：
   │      proc.onData 追加原始字节环形缓冲（大小/策略留 builder）
   └─ TUI 注入通道（现有，自动续接先例）
```

- PWA：manifest + xterm.js + 少量原生 JS；静态资源由 sidecar 直出，手机扫码即得。
- 会话定位：API 用 **termId**（main 进程 terms Map 的 key，顺序编号、每次启动重编；持久 sessionId 存在但未记录在 term 上）。
- 会话列表字段按 main 进程可得的最小集：termId + cwd（spawn 时记录）+ 最近输出片段 + 粗粒度 active/idle（按最后输出时间）。标题与 busy/done 状态在渲染进程，需 IPC 桥接才能拿到——用户已拍板：不追求桌面级标题保真。

## 留给 builder 的（实现者自行决定）

- WS 消息协议具体形态（帧类型、背压、断线重连与 scrollback 补洞）。
- scrollback 回放缓冲大小与回放策略（全量/截断）。
- token 生成与轮换细节、二维码库选择。
- 端口选择与占用处理。
- 二期审批检测规则（识别哪些提示文案模式、误判兜底）。

## 风险

- **仅局域网**：离开家庭/公司网络不可用——明确出范围，用户已接受。
- **xterm.js 手机渲染保真度**：复杂 TUI（全屏程序、特殊色彩）在手机上可能有渲染瑕疵；Claude Code 自身 TUI 是主要场景，够用。
- **双端同时输入**：输入共享意味着两边可能互相干扰（如桌面端正在打字时手机也发）——与"同一终端两块键盘"语义一致，不做仲裁。

## 参考（先例，仅借鉴模式；许可证已核）

| 项目 | 许可 | 借鉴点 |
|---|---|---|
| 9remote（decolua/9remote） | Apache-2.0 | 手机/浏览器终端 UI 模式（唯一许可干净的可搬代码候选） |
| Happier（happier-dev/happier） | MIT | relay + E2E 架构（二期外演进参考）；"attach 运行中会话"语义 |
| tarobird（cloveric/tarobird） | AGPL-3.0 | 仅理念：聊天式手机远控 CLI agent，交互最活跃 |
| handmux（handmux/handmux） | AGPL-3.0 | 仅理念：tmux 驱动 live session 的镜像模式 |
| xterm.js | MIT | 终端渲染标准件，所有同类项目的公共选择 |