# 行为

## 1. 官方卡片先显示

插件**不注册** `approval/request` 监听，也不替审批服务作答。请求照常进入官方答案链，由 Web UI 的审批卡接管：

1. 客户端收到转发来的审批请求，`PendingApproval` 注册为 Session 的 pending interaction（卡的状态就位）。
2. 主视图里的 Session：卡就在用户眼前，插件不动作。
3. 不是主视图的 Session：等待约 900 ms（让卡先完成渲染），再由 Client 半向 Host 申请一张通知卡。

通知本身不进 Session 日志、不传 `sessionId`，因此点通知按钮不会往会话里注入消息，也不会唤醒会话。

## 2. 通知的三个动作

| 动作 | 结果 |
|---|---|
| 允许一次 | Client 半调用 `pending.answer('allowed-once')`，官方卡片以同一结果收尾 |
| 拒绝 | Client 半调用 `pending.answer('rejected')` |
| 在当前会话询问 | Host 把这次请求的简短描述作为消息发给你正在看的会话（见 §4） |

按钮结果由 Host 记录为通知状态（`allow` / `deny` / `ask` / `timeout` / `dismissed` / `cancelled`）。持有该卡的页面只在有通知待处理期间订阅通知插件的 `/dsh-notice/events` 事件流（每帧是完整通知列表）：看到自己的通知离开列表时，向 Host 读**一次**状态，读到 `allow` / `deny` 才回答卡片；没有常驻轮询。只有当页面没有 `EventSource`、或事件流永久失效（`CLOSED`）时，才退回 700 ms 的保底轮询（上限 240 次）；事件流临时断线由 `EventSource` 自动重连并在 `open` 时重放全量状态。

超时（120 秒）、左划忽略、卡片在别处被回答、页面切到该 Session、或通知被宿主撤下时：通知消失，**卡片保持原状**，由用户直接在卡上决定。

## 3. 通知内容

- 标题：`审批请求：<工具名>`（标题是单行省略，工具名必须留在可见处）。
- 正文：`描述：<请求方给的原因>` + 一句「点『在当前会话询问』可以让当前会话的 AI 解释这次请求」。通知卡正文约 6 行后内部滚动，所以描述放第一行。
- 页脚：待审批 Session 的标题（读投影，取不到时回退 Session id）。
- 颜色：`WARN`。

## 4. 「在当前会话询问」

Host 选择**最近一次可见页面上报的主视图 Session**作为目标（没有可见上报时退回发起页面自己的当前 Session），然后：

- 目标 Agent 已加载：`agent.steer(message)`。空闲会话立即开一轮；运行中的会话在下一个 step 边界消费，因此消息在运行中也会进入上下文。
- Agent 未加载（冷会话）：`sessionController.prompt({ mode: 'queue' })` 唤醒并投递。

消息是 `role: 'user'`、`source.kind: 'cordis-host-runner'`，正文为英文（模型可见文本），引用待审批会话的标题 / id、工具名、请求方原因，并明确告诉模型：用户还没决定、不要声称已批准或已拒绝。文本包含 `<approval_question>` 包裹与一问一答的边界说明。

## 5. Presence

Client 半每 10 秒上报一次「主对话当前显示的 Session」：

- 身份取会话列表里 `retainedBy.mainView > 0` 的那一行；主页面上报空字符串。
- 记录带 `visible`（`document.visibilityState`），Host 侧 30 秒过期。
- 用途只有两个：给「在当前会话询问」选目标；让发起页面之外的页面也能判断当前视图（后者尚未使用，见边界）。

## 6. 去重

同一张卡被多个页面持有（多窗口）时，通知按 `sessionId + callId + toolName + reason` 去重：先到的创建通知，后到的复用同一个 id 并一起订阅同一事件流；按钮结果对所有页面一致。
