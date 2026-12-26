# Approval intercept

先让官方审批卡显示，再为「不在主视图里的会话」补一张通知卡；通知卡可以直接允许 / 拒绝那张卡，也可以把这次请求交给当前会话的 AI 解释。

## 特性

- **不抢卡**：审批请求始终由官方审批器持有，官方审批卡先显示；通知只是伴随提醒，卡本身随时可以直接回答。
- **只提醒看不见的卡**：待审批的会话不是主对话正在显示的那个时，才发通知；主视图里的审批不会重复打扰。
- **三种动作**：允许一次、拒绝、在当前会话询问。
  - 允许 / 拒绝通过 `PendingApproval.answer()` 回给同一张卡，不产生额外的用户消息。
  - 「在当前会话询问」向**你正在看的会话**注入一条 user 角色消息（文本英文，模型可见），让该会话的 AI 解释这次请求要做什么、有什么影响；空闲会话会被唤醒，运行中的会话在下一个 step 边界收到（`agent.steer`）。
- **如实收尾**：超时、左划忽略、卡片在别处被回答时，通知自动撤下；不会替你决定，也不会移动你的视图。同一次审批的通知被忽略或超时后**不会再次弹出**，直到它被回答或撤下。
- **事件驱动**：只在有通知待处理时订阅 `/dsh-notice/events`；通知离开列表时向 Host 读一次状态。没有 `EventSource` 或事件流永久失效的页面才退回保底轮询。

## 安装

1. 取得插件目录（二选一）：
   - `git clone https://github.com/qeggs-dev/dsh-approval-intercept.git`
   - 或解压 `dist/local-approval-intercept-1.1.9.tgz` 得到 `package/`
2. **Plugins → Add plugin**，选择该目录。
3. 确认 **审批拦截** 行已启用。
4. **刷新页面一次**：Client 半不属于已经打开的页面。
5. 改过 Host 代码后，`remove_bundle` → `install_bundle` 会换模块代（或重启 DSH）。

## 快速开始

保持页面停在会话 A，让会话 B 触发一次审批（B 需要已经打开过、审批卡已被 UI 接手）。几秒内左上角出现「审批请求：<工具>」通知卡：

- **允许一次**：会话 B 的那张卡被批准一次。
- **拒绝**：会话 B 的那张卡被拒绝。
- **在当前会话询问**：会话 A 收到一条消息，AI 解释这次请求。

## 文档

- [行为](docs/behavior.md)：卡片先显示、通知时机、三个动作、presence 与询问目标。
- [边界](docs/boundaries.md)：未打开会话、主视图判定、子代理、多窗口、超时与刷新。
- [验证](docs/verification.md)：三条离线 harness 与实机验收步骤。

## 环境

- DSH 0.2.x–0.4.0-alpha.1（Host 与 Web UI），依赖宿主提供的 `notice`、`webServer`、`agents` 服务。
- 浏览器准入按版本分流：0.2.x 在插件内调用 `connection.requestRejection(request)`；0.3.x 的 `webServer` 在分发前要求 Peer（默认 `auth: 'required'`），插件不再二次调用连接准入（对桌面页 `dsh-app://app` 重跑信任栅栏会 403）。没有 Connection 服务时退回 Origin + 进程令牌。
- Client 半兼容状态表的加载顺序与关联服务键迁移：0.4.0-alpha.1 起 Cordis 关联键从 `uiSession.sessionStatus` 改为 `uiSession:sessionStatus`（属性访问 `ctx.uiSession.sessionStatus` 不变）；插件优先用新键（`ctx.get` / `ctx.inject`），旧键保留为回退，0.2.x 的属性路径仍然最先尝试。

## English

The official approval card renders first; this plugin adds a companion notice only when that card belongs to a Session outside the main view. The notice can allow once, reject, or ask the Session you are viewing to explain the request (a user-role message delivered with `agent.steer`, so a running Session receives it at its next step).

## 许可证

MIT，见 [LICENSE](LICENSE)。
