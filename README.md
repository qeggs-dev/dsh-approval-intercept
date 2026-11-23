# Approval intercept

审批拦截：当审批来自「主对话当前没有显示的会话」时，把决定搬到一张通知卡片上，而不是把官方审批卡片塞进一个没人看的会话列。

## 为什么

官方审批卡片渲染在**发起审批的那个会话**的对话列里。用户正在看别的会话（或首页）时，卡片会安静地等在后台会话里，看起来像卡住了；如果那个会话根本没在页面里打开，请求会直接按 `unavailable` 失败关闭。

## 行为

1. Host 半在审批应答链最前面注册 `approval/request` 监听（`prepend`）。
2. Client 半把「主对话当前显示的会话」报给 Host（会话列表里 `retainedBy.mainView > 0` 的那一行），每 10 秒心跳一次。
3. 请求来自其它会话时，Host 抢下这次审批，创建通知卡片：
   - **允许一次** → `allowed-once`
   - **拒绝** → `rejected`
   - **默认卡片** → 交回官方答案链（`next()`）
   - 超时（120 秒）、左划忽略、点击卡片、被新卡片挤掉 → 同样交回官方答案链
   - 卡片正文第一行就是请求自己的描述（`描述：…`）；工具名放在标题、会话名与 id 放在页脚。通知卡的正文大约 6 行后变成内部滚动，把长说明放前面会把描述挤到看不见。
4. 点「默认卡片」或点卡片本身时，Host 发一个「打开这个会话」的交接；客户端在 2 秒内轮询到并切到该会话，官方卡片随即出现在可见的对话列里。超时或左划忽略只把决定交回官方答案链，**不移动你的视图**。
5. 子代理会话（`origin: 'subagent'`）不拦截：那里由 `subagent-access` 的通知流程负责。
6. 没有任何页面在报存在（例如装上插件前就打开的旧页面）时，一律交回官方卡片——宁可退回默认行为，也不越权替用户猜。

## 安装与刷新

- **Plugins → Add plugin**，选择本目录或 `dist/*.tgz`。
- 装好后**刷新一次页面**：Client 半不属于已经打开的那个页面；没有 Client 上报前，Host 会一直走官方卡片（透明降级）。

## 边界

- 「主对话」只认 `mainView`。右侧栏里打开的子代理会话、侧栏里保留的后台标签不算「正在看」，所以那些会话的审批仍会变成通知卡片（这也是有意的：不确定时宁可多弹一张可操作的通知）。
- 通知卡片不写进会话日志（`sessionId` 不传给通知服务），所以按钮点击不会给会话注入消息、也不会唤醒会话；卡片标题栏里的会话名只是显示用的 `sessionTitle`。
- 审批策略为 `never` 时服务在派发前就拒绝，本插件不会参与。
- 会话标题是尽力读取的投影；取不到时显示会话 id。

## 本地验证

`node scripts/host-harness.mjs` 用假 Host 跑一遍 Host 半的全部分支：无页面上报、其它会话拦截、允许 / 拒绝 / 默认卡片、超时、忽略、请求中止、子代理跳过、被监视会话放行、隐藏页面、首页、presence 过期、坏 token、外部 Origin。

## English

Approvals in the desktop profile are answered by the Web UI card rendered into the requesting Session's own conversation column. When the user is looking at another Session, that card waits where nobody sees it.

This plugin claims `approval/request` (prepended) when the requesting Session is not the one retained by `mainView` in any visible page, and asks through a notice card with three actions: allow once, reject, and hand the decision back to the official card. Timeout (120 s), swipe-dismiss, a body click, or the explicit third button all delegate with `next()`; the Host also asks the pages to switch to that Session so the official card lands in a visible column. Subagent Sessions are left to `subagent-access`. With no live page reporting (a page that predates the plugin), every request is delegated — the default UI is never silently lost.
