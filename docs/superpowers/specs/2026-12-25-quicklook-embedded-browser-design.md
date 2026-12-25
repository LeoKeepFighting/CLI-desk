# 速览窗内嵌浏览器（一期，弃用 ego）— 设计决定

日期：2026-12-25 · 状态：待审（builder check 后交用户）

## 背景与为什么

- 12-23：速览窗"attach 外来 ego 窗口"方案不贴合，两轮止损回退（代码停 3820e6f）。不贴合是跨进程 SetWindowPos attach 的整类坑（PlaceZ no-op、Z 序、DPI、闪烁），根因修复证过又被回退丢弃，残余疑点（"渲染进程测量≠实际绘制槽位"）未证。
- 12-23~24：ego-lite 页面 Snapshot 定向逆向完成（规则全集在 `docs/knowledge/rea-ledger.md` 2026-12-24 节，产物 `docs/knowledge/rea-evidence\`）。暴露面：CDP `Page.captureSnapshot`、页内 `ego.snapshot(id?,{scope})`、`ego.sendCDPMessage()`。
- 12-25 用户拍板：一期用 **WebContentsView** 内嵌速览窗网页，并**弃用 ego**——接管桥因此从二期提进一期；接管交互借鉴 ego 现有的控制语义（`user_control` / `handOff()` / `takeOverTaskSpace()` / `waitForControl()`）与底部控制条 UI（用户截图参考：ego 窗口底部浮条 = 空间名 + "🤖 Agent 正在控制" + 接管 + 停止任务）。

## 目标 / 非目标 / 反目标

**目标**

1. 速览窗网页全部由 cli-desk 自己的 WebContentsView 渲染；桌面零 ego 窗口；不贴合类问题消失。
2. agent 经桥感知与操作页面：快照语法与 ego 全同；操作走 CDP；控制语义与 ego 状态机一致。
3. 用户可围观（遮罩零遮挡视觉、只拦输入），并可显式接管 / 归还（底部条按钮）。
4. 一期内删除 ego 代码路径；agent 侧技能替换。

**非目标**

- 不重建 ego 引擎、不追求 CDP 全功能对齐（只做桥所需子集 + 直通）。
- 不做 ego-browser CLI 兼容（技能重写，命令面最小化）。
- 不做状态机之外的用户/agent 冲突仲裁。

**反目标**（技术上可行但做了就是失败）

- 不再引入跨进程窗口 attach / 覆盖摆位（已止损的东西）。
- agent 模式下内嵌 view 不抢终端键盘焦点。
- 遮罩不压暗、不遮挡页面内容（四周渐变提示环是边缘装饰，不覆盖内容区）。

## 约束

- Electron 45.3.0。WebContentsView 是浮在窗口 DOM 之上的原生层：CSS transform 驱动不了它；面板自己的 DOM 元素也盖不住它 → 遮罩与控制条必须经 preload 注入页面内部。
- 原生 view 无 alpha 通道 → 开合动画里网页只能跟随滑动，不能渐隐（渐隐只存在于面板框层）。
- ego 闭源不可 fork（`docs/rust-rewrite-feature-map.md` §4），只能复现语义。
- 将来 Rust 重写走 Tauri/WebView2 路径："一标签一 view" 与 WebView2 控制器一对一映射；渲染层保持纯 HTML/CSS/JS，不加深 Electron 专属耦合。
- 产物全 E 盘。

## 方案对比（已拍板）

| 方案 | 结论 | 理由 |
|---|---|---|
| WebContentsView（主进程管 view） | **选** | 摆位权收回主进程，attach 类坑整类消失；Electron 45 官方主线；CDP 在手；Tauri 平移一对一 |
| `<webview>` tag | 否 | 遗留/维护态；多标签焦点/后台节流历史坑；CDP 绕一层；无 Rust 映射 |
| 继续覆盖 + 修缺陷 | 否 | 两轮未收敛、残余疑点未证、用户已拍板转向；agent 页终究要桥 |

**一期范围（12-25 拍板）**：弃用 ego → 桥进一期。内部顺序 ① view 层（用户网页先内嵌）→ ② 桥（agent 搬进内嵌页）→ ③ 拆 ego 代码路径 + 换技能；每步有可用状态。开发期 ego 二进制保留作 diff 验收基准，一期验收后再议卸载。

## 设计

### 1. View 层

- 每个网页标签一个 WebContentsView；主进程负责创建/销毁/`setVisible`；独立 session partition（与 cli-desk 主界面隔离）。
- bounds：渲染进程槽位矩形（ResizeObserver）→ IPC → 主进程 `setBoundsView`；面板改宽、窗口 resize 同步。
- 焦点：agent 模式 view 不可聚焦（键盘归终端）；用户模式点「接管」时焦点进页面；「归还」时焦点回终端。
- 动画：面板开/关对称（`.22s` panel-in / 新增 panel-out，同款缓动）；动画期间主进程按帧插值 view bounds（渲染进程发一次触发指令，主进程用同一条 cubic-bezier 插值），网页跟随滑动；网页不渐隐（无 alpha）。

### 2. 控制状态机（借鉴 ego）

- 每 view 一个 ownership：`agent` | `user`。
- 按钮：「接管」（agent→user）、「归还 agent」（user→agent）。
- **用户页可被 agent 操作**（用户 12-25 拍板"可以碰"）：agent 对用户页的首次操作自动把 ownership 翻到 agent（遮罩+底部条随之出现，用户经「接管」拿回）；不做"交给 agent"预授权按钮（作者定，最小面）。
- agent 侧：user 模式下所有操作指令被桥明确拒绝（"用户正在操作"）；agent 暂停并轮询状态，发现归还后重拍快照继续——写进新技能约定。等价于 ego 的 `handOff()` / `user_control` / `takeOverTaskSpace()` / `waitForControl()` 语义。
- 用户手动点击只在 user 模式生效（agent 模式被遮罩拦截）→ 输入不冲突，无需仲裁机制。

### 3. 遮罩与底部控制条（preload 注入）

- **遮罩**：本体零 tint（不遮挡页面内容），拦全部输入（pointer/wheel/keyboard），仅 agent 模式生效；**四周渐变提示环**（2px 渐变描边 + 极淡边缘晕影，色板随 cli-desk 主色）提示"agent 在接管"，user 模式无任何提示（用户 12-25 补充）；首次误点弹一次性轻提示"围观中——点「接管」即可操作"。
- **底部条**：页面底部居中浮动深色 pill（参考 ego 截图）。上行 = 标签标题；下行 = 状态（"🤖 Agent 正在控制" / "你已接管"）；右侧 = 「接管」↔「归还 agent」切换按钮 + 「停止任务」（对绑定的终端会话发 Ctrl+C；用户 12-25 拍板保留）。
- 遮罩与条由桥的 preload 注入页面内部，页面导航后自动重注入；条在两种模式下始终可点（接管按钮在遮罩之上）。
- 底部条的显隐：仅当 ownership=agent、或（曾被 agent 操作且所属任务仍存活，即任务中的 user 模式）时显示；用户打开的网页默认无条；任务完成时遮罩与条自动消失（见 §6）；开始页等非网页视图无条。
- 不借鉴 ego 的：右上"与我的 Agent 聊天"pill（聊天在终端）、"正在浏览网页"toast（agent 动态终端可见）、条左侧疑似暂停图标（语义不明不猜）。

### 4. Snapshot（感知）

- `Accessibility.getFullAXTree` → 按 rea-ledger 规则格式化：头部 `[p<N> "title"]`（N=任务内页序号，p1 起；与 ego 输出逐字节对齐，验收基线）、2 空格/层缩进、类型 token（属性类型 0-21 + AX 角色 switch）、`text "…"` 叶、`ref=N` 每页顺序计数器、`loc=` 三种稳定定位符（role:/css:/href:）、`url=` 注解、iframe 内联 root、subtree scope。
- 4 个低优先未知（200 字符截断触发字段 / 长名 loc 过滤 / includeActionMarks / genericcontainer 下游用途）实现时按合理行为定，不阻塞。
- 验收：开发期同页与 ego 输出 diff 收敛（ego 语料仍在）；验收通过后 ego 退役。

### 5. 操作（agent 手）

- `webContents.debugger` 挂 CDP：Input（click/type/wheel）、DOM/Runtime（JS 片段）、Page.navigate；另开 **CDP 直通**命令（`sendCDPMessage` 等价，比 ego 原能力多）。
- 选择器：`loc=`（role:/css:/href:）解析到 CDP 操作；`ref=N` 在快照内映射。

### 6. 任务语义

- **任务是一等对象**（作者定，镜像 ego task space）：名字、页列表（页序号 p1..pN）、ownership、状态（ready / user_control / finished / closed）。agent 经桥命令 `task create <name>` 创建，一个目标一个任务。
- agent 认领的页面 = 隐藏 view + 🤖 标签（认领即隐藏、点标签才显示+贴面板——与今日交互一致）；🤖 标签与后台列表条目显示**任务名**（与今日"窗口标题=空间名"同语义）。
- 每个网页 view 记录 **origin**（用户打开 / agent 打开），决定任务完成时的去向。
- `task finish({keep})`：**origin=user 的页不销毁**——ownership 自动回 user、遮罩与底部条自动消失（用户 12-25 补充：页面保留继续用）；origin=agent 的页默认销毁，keep 列出的页保留为用户页（同样回 user ownership、隐藏条）——镜像 ego keep 语义。
- view 在 finish 之外被销毁（等价今日后台列表"彻底关闭"）→ 桥把任务标记 closed；agent 下一条命令收到明确"任务已关闭"错误（镜像 ego closed 状态）。
- 内存策略（隐藏是常态，作约束写死）：隐藏 view 在任务存活期间不销毁（快照/操作需要活 renderer）；仅在关标签 / finish / 应用退出时销毁。

### 7. Agent 接口

- 命名管道桥 API（复用 Clash 集成的命名管道模式）+ 小 CLI 封装。
- 命令面最小化：task create / task finish({keep}) / snapshot / click / type / navigate / tab 管理 / 控制状态 / cdp 直通。
- view↔终端会话绑定（供"停止任务"用）：主进程 spawn PTY 会话时往 env 注入 `CLI_DESK_TERM_ID`，桥 CLI 连桥时带上，主进程反查归属会话。
- 技能替换：ego-browser → 新技能（快照语法、控制语义、轮询约定）；ego 退役后旧技能弃用。

### 8. 面板 chrome

- pv-toolbar 承担浏览器 chrome：后退/前进/刷新 + 当前 URL 显示；zoom/计数保留。内嵌 view 自身无 chrome（ego 窗口里的标签栏/地址栏随之消失）。

### 9. ego 拆除

- 删：`ql:openWeb` 的 ego 启动、watcher/认领链、`ego-helper.ps1` attach 链、`EGO_DIRS`、`linkTarget` 的 'ego' 选项、覆盖摆位代码。
- 留（开发期）：ego-lite 二进制作验收语料。

## 剩余给 builder 的

- Electron 45 细节核实：view 聚焦 API（`setFocusable`?）、多 view 与主渲染进程焦点争用、partition 命名方案。
- bounds 同步与动画插值实现（单次 IPC 触发 + 主进程定时器 vs 逐帧 IPC）；缓动与 CSS 变量对齐。
- preload 注入隔离：遮罩/条的 z-index 与页面自身样式冲突处理。
- 快照格式化器工程拆分（AX 树 → ledger 映射表驱动）。
- 命名管道 API schema、CLI 打包形态。
- 错误路径：view 崩溃、管道断连、ego 语料不可用。
- 后台 view 内存策略（每 view 一个渲染进程；throttle 或销毁重建，builder 定）。

## 风险

- 快照保真度缺口 → agent 感知降级；缓解：diff 验收 + CDP 直通兜底。
- 焦点争用（view vs 终端 vs 面板）→ 一期①重点验证项。
- 内存（每 view 进程）→ 后台策略见 builder。