# 验证

## 离线 harness

```sh
node scripts/host-harness.mjs            # Host：纯函数、路由、通知状态机、询问投递、浏览器准入
node scripts/client-harness.mjs          # Client（无 EventSource 的保底路径）：卡片先显示、延迟通知、三动作、外部回答、主视图切换、忽略/超时后不重复弹
node scripts/client-events-harness.mjs   # Client（事件驱动路径）：EventSource 帧驱动、稳态零轮询、断开重连与永久失败的保底轮询
```

三条 harness 都用假 Host / 假 Session UI，不启动 DSH。

- Host harness 覆盖：`noticeBody` / `approvalIdentity` / `approvalQuestionText` / `pickAskTarget` / `originAllowed`；token、presence、notice（创建 / 去重 / 查询 / 撤销）、四类按钮结果、超时、未知通知 404、坏 token、外部 Origin、0.2.x `connection.requestRejection` 的 401/403/放行、0.3.x 不再二次调用 `connection.admit`（避免 `dsh-app://app` 页面被信任栅栏 403）、写路由仍校验进程令牌。
- Client harness 用 `node:vm` 载入 `client.js`，以脚本化 fetch 和手动定时器驱动：初始 presence、延迟 900 ms 才申请通知、通知 payload、allow/deny 回写 `pending.answer`、ask/timeout 不回答、主视图卡不发通知、已结算卡不发通知、外部回答撤下通知、切到该会话撤下通知、忽略/超时后同一 pending 不再重复弹通知、销毁后定时器清空。这条不提供 `EventSource`，验证的是保底轮询路径。
- Client events harness 用假 `EventSource` 驱动事件路径：有待处理通知才开流、流地址与凭据、通知在流里仍存在时不读状态、稳态 10 秒不读一次通知状态、通知从列表消失时只读一次状态并回答卡片、ask/timeout 抑制重弹、临时断开不启动轮询、永久失败（`CLOSED`）才退回保底轮询、销毁清空定时器。status 属性不存在时，先注入 0.4.0-alpha.1 的关联键 `uiSession:sessionStatus`（并断言它是第一个 inject 依赖），旧的 `uiSession.sessionStatus` 作为第二个回退依赖保留；0.3.x 的属性路径由不提供 `EventSource` 的 client harness 覆盖。

## 实机验收

1. `remove_bundle` → `install_bundle`（Host 换模块代），刷新页面（Client 半）。
2. 页面停在会话 A；让会话 B 触发一次需要审批的工具调用（B 需要打开过，卡已就绪）。
3. 约 1 秒内左上角出现 `审批请求：<工具>` 通知卡；卡片仍在 B 的对话列里等待。
4. 点「允许一次」：B 的卡片消失，工具调用按 `allowed-once` 继续；通知在 A 里消失。
5. 重复一次点「拒绝」：B 得到 `rejected`。
6. 点「在当前会话询问」：A 收到一条 user 消息，AI 解释 B 的请求；B 的卡仍在，等用户决定。
7. 不点通知：120 秒后通知自动消失，B 的卡仍在。
8. 在 B 的卡上直接回答：A 的通知随即撤下。
9. 页面切到 B：之后再产生的同会话卡不再发通知。

## DSH 0.4.0-alpha.1 实机验收

1. 页面内 `window.__APPROVAL_INTERCEPT__`：`version` 为当前版本，`applied: true`，`status: true`，`statusSource` 指出状态表的来源（`property` 属性访问 / `service:uiSession:sessionStatus` 新键 / `inject:uiSession:sessionStatus` 新键等待后注入 / `service:uiSession.sessionStatus`、`inject:uiSession.sessionStatus` 旧键回退）；`[data-slot-error]` 为 0，页面无由旧键回退引起的异常。裸 `curl` 访问 `/approval-intercept/token`、`/notice` 为 401；页面内 fetch 为 200。
2. 页面停在主视图会话 A；后台会话 B 触发审批，约 1 秒内出现通知卡，`noticeEvents` 为 `open`。
3. 通知点「允许一次」：B 的官方卡消失、工具按 `allowed-once` 继续；通知消失，`noticeEvents` 回到 `idle`（没有其他待处理通知时）。
4. 通知点「拒绝」：B 得到 `rejected`。
5. 通知点「在当前会话询问」：A 收到解释消息，B 的卡保持等待。
6. 忽略 / 120 秒超时：通知消失，B 的卡仍在，且同一次审批不会再次弹通知。
7. 页面切到 B 后，B 的新审批不再发通知。

## 已核对 / 未核对

- 已核对：两条 harness 的退出码与断言数；Host 路由从页面（带浏览器凭据）可用、裸 `curl` 被 401；通知卡在页面里的标题 / 正文 / 三按钮；按钮结果回写到卡片的 `outcome`。
- 未核对（需要真实多窗口/跨平台）：同一张卡被两个窗口同时持有时的通知去重时机；最小化窗口后的 presence 行为。
