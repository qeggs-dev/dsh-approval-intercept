/**
 * Offline harness for the approval-intercept Host half: `node scripts/host-harness.mjs`.
 *
 * Builds a fake Cordis context (notice, web server, agents, projection reads),
 * then drives the registered routes and the pure decision helpers.
 */

import { Readable } from 'node:stream'

const host = await import('../index.js')

const routes = new Map()
const notices = new Map()
const steered = []
const warnings = []
let noticeSequence = 0
let connectionStub

const ctx = {
  logger: { warn: (message) => warnings.push(String(message)) },
  webServer: {
    getOrigin: () => 'http://127.0.0.1:1234',
    register({ path, handler }) {
      routes.set(path, handler)
      return () => routes.delete(path)
    },
  },
  effect(fn) {
    return fn()
  },
  get(name) {
    if (name === 'connection') return connectionStub
    if (name === 'sessionController') {
      return {
        projections: async ({ sessionId }) => ({ values: { title: sessionId === 'session-B' ? '待审批的会话' : sessionId } }),
      }
    }
    return undefined
  },
  agents: {
    get: (id) => (id === 'session-main' || id === 'session-other'
      ? { steer: (message) => { steered.push({ id, message }) } }
      : undefined),
  },
  notice: {
    create(options) {
      noticeSequence += 1
      const record = { id: `notice-${String(noticeSequence)}`, options, resolve: null, result: null }
      record.result = new Promise((resolve) => { record.resolve = resolve })
      notices.set(record.id, record)
      return { id: record.id, result: record.result }
    },
    dismiss(id) {
      const record = notices.get(id)
      if (record === undefined) return false
      notices.delete(id)
      record.resolve({ noticeId: id, action: 'dismissed' })
      return true
    },
  },
}

host.apply(ctx)

const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve() }

const checks = []
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  checks.push(label)
  console.log(`ok  ${label} = ${JSON.stringify(actual)}`)
}

async function getJson(path, headers = {}) {
  const handler = routes.get(path.split('?')[0])
  const res = { status: 0, writeHead(status) { this.status = status; return this }, end(payload) { this.payload = payload } }
  await handler({ method: 'GET', url: path, headers }, res)
  return { status: res.status, body: res.payload === undefined ? undefined : JSON.parse(res.payload) }
}

async function postJson(path, payload, headers = {}) {
  const handler = routes.get(path)
  const req = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')])
  req.method = 'POST'
  req.url = path
  req.headers = {
    origin: 'dsh-app://app',
    'x-dsh-approval-intercept': TOKEN,
    ...headers,
  }
  const res = { status: 0, writeHead(status) { this.status = status; return this }, end(payload) { this.payload = payload } }
  await handler(req, res)
  return { status: res.status, body: res.payload === undefined ? undefined : JSON.parse(res.payload) }
}

const tokenResult = await getJson('/approval-intercept/token')
const TOKEN = tokenResult.body.token

// ---- pure helpers -------------------------------------------------------
check('notice body leads with the description', host.noticeBody({ reason: '执行一次命令' }).startsWith('描述：执行一次命令'), true)
check('notice body mentions the ask action', host.noticeBody({ reason: 'x' }).includes('在当前会话询问'), true)
check('notice body names the empty reason', host.noticeBody({ reason: '' }).includes('（请求没有说明原因）'), true)
check('approval identity is stable', host.approvalIdentity({ sessionId: 's', toolName: 't', reason: 'r' }), 's\u0000\u0000t\u0000r')
check('approval identity separates call ids', host.approvalIdentity({ sessionId: 's', callId: 'c1', toolName: 't' }) === host.approvalIdentity({ sessionId: 's', callId: 'c2', toolName: 't' }), false)

const question = host.approvalQuestionText({
  sessionId: 'session-B',
  sessionTitle: '待审批的会话',
  toolName: 'request_approval',
  reason: '删除临时目录',
})
check('question names the pending Session', question.includes('"待审批的会话" (session-B)'), true)
check('question names the tool', question.includes('Tool: request_approval'), true)
check('question quotes the reason', question.includes('Request reason: 删除临时目录'), true)
check('question tells the model not to decide', question.includes('do not claim it was approved or rejected'), true)
check('question is model-facing English', /<approval_question>[\s\S]*Explain what the request would do/.test(question), true)
const longReason = host.approvalQuestionText({ sessionId: 's', sessionTitle: '', toolName: 't', reason: 'x'.repeat(2000) })
check('question clips a long reason', longReason.includes('…'), true)
check('question stays bounded', longReason.length < 1200, true)

check('ask target picks the newest visible Session',
  host.pickAskTarget([
    { sessionId: 'old', visible: true, at: 1000 },
    { sessionId: 'new', visible: true, at: 2000 },
    { sessionId: 'hidden', visible: false, at: 3000 },
    { sessionId: 'expired', visible: true, at: 0 },
  ], 'fallback', 30_000, 30_000), 'new')
check('ask target ignores an expired report',
  host.pickAskTarget([{ sessionId: 'expired', visible: true, at: 0 }], 'fallback', 30_001, 30_000), 'fallback')
check('ask target falls back to the raising page',
  host.pickAskTarget([], 'session-main', 1000, 30_000), 'session-main')
check('ask target rejects an empty choice',
  host.pickAskTarget([{ sessionId: '', visible: true, at: 9 }], '', 1000, 30_000), '')

check('origin: missing is accepted', host.originAllowed(undefined, 'http://127.0.0.1:1234'), true)
check('origin: null is accepted', host.originAllowed('null', 'http://127.0.0.1:1234'), true)
check('origin: desktop page is accepted', host.originAllowed('dsh-app://app', 'http://127.0.0.1:1234'), true)
check('origin: listener origin is accepted', host.originAllowed('http://127.0.0.1:1234', 'http://127.0.0.1:1234'), true)
check('origin: foreign http is rejected', host.originAllowed('https://evil.example', 'http://127.0.0.1:1234'), false)
check('origin: non-http scheme is accepted', host.originAllowed('file:///tmp/x', 'http://127.0.0.1:1234'), true)

// ---- routes -------------------------------------------------------------
check('token route answers', typeof TOKEN, 'string')
check('token route is not empty', TOKEN.length > 10, true)

let result = await postJson('/approval-intercept/presence', { pageId: 'page-1', sessionId: 'session-main', visible: true })
check('presence accepted', result.status, 200)
result = await postJson('/approval-intercept/presence', { pageId: 'page-1', sessionId: 'session-main', visible: true }, { 'x-dsh-approval-intercept': 'wrong' })
check('presence rejects a bad token', result.status, 403)
result = await postJson('/approval-intercept/presence', { pageId: 'page-1' }, { origin: 'https://evil.example' })
check('presence rejects a foreign origin', result.status, 403)

// a displayed card in session-B, while session-main is the visible Session
result = await postJson('/approval-intercept/notice', {
  sessionId: 'session-B',
  toolName: 'request_approval',
  reason: '删除临时目录',
  callId: 'call-1',
  currentSessionId: 'session-main',
})
check('notice created', result.status, 200)
const firstNoticeId = result.body.id
const firstNotice = notices.get(firstNoticeId)
check('notice title names the tool', firstNotice.options.title, '审批请求：request_approval')
check('notice body leads with the description', firstNotice.options.notice.startsWith('描述：删除临时目录'), true)
check('notice actions', firstNotice.options.actions.map((action) => action.id), ['allow', 'deny', 'ask'])
check('notice carries no sessionId', firstNotice.options.sessionId, undefined)
check('notice footer names the Session', firstNotice.options.sessionTitle, '待审批的会话')
check('notice timeout', firstNotice.options.timeout, 120)

result = await postJson('/approval-intercept/notice', {
  sessionId: 'session-B',
  toolName: 'request_approval',
  reason: '删除临时目录',
  callId: 'call-1',
  currentSessionId: 'session-main',
})
check('duplicate create reuses the notice', result.body.id, firstNoticeId)
check('only one notice exists', notices.size, 1)

result = await getJson(`/approval-intercept/notice?id=${encodeURIComponent(firstNoticeId)}`)
check('notice state is pending', result.body.state, 'pending')

firstNotice.resolve({ noticeId: firstNoticeId, action: 'button', buttonId: 'allow', label: 'x' })
await settle()
result = await getJson(`/approval-intercept/notice?id=${encodeURIComponent(firstNoticeId)}`)
check('allow is polled as allow', result.body.state, 'allow')

// deny
result = await postJson('/approval-intercept/notice', { sessionId: 'session-B', toolName: 'request_approval', reason: 'r2', callId: 'call-2' })
const denyId = result.body.id
notices.get(denyId).resolve({ noticeId: denyId, action: 'button', buttonId: 'deny', label: 'x' })
await settle()
check('deny is polled as deny', (await getJson(`/approval-intercept/notice?id=${encodeURIComponent(denyId)}`)).body.state, 'deny')

// ask
result = await postJson('/approval-intercept/notice', { sessionId: 'session-B', toolName: 'request_approval', reason: 'r3', callId: 'call-3', currentSessionId: 'session-main' })
const askId = result.body.id
notices.get(askId).resolve({ noticeId: askId, action: 'button', buttonId: 'ask', label: 'x' })
await settle()
check('ask is polled as ask', (await getJson(`/approval-intercept/notice?id=${encodeURIComponent(askId)}`)).body.state, 'ask')
check('ask steers the visible Session', steered.length, 1)
check('ask steers the main Session', steered[0].id, 'session-main')
check('ask message names the pending Session', steered[0].message.content[0].text.includes('session-B'), true)
check('ask message is a user-role message', steered[0].message.role, 'user')
check('ask message keeps the runner source', steered[0].message.source.kind, 'cordis-host-runner')

// ask target falls back to the raising page when presence is stale
await new Promise((resolve) => setTimeout(resolve, 5))
const originalNow = Date.now
Date.now = () => originalNow() + 120_000
result = await postJson('/approval-intercept/notice', { sessionId: 'session-B', toolName: 'request_approval', reason: 'r4', callId: 'call-4', currentSessionId: 'session-other' })
const askFallbackId = result.body.id
notices.get(askFallbackId).resolve({ noticeId: askFallbackId, action: 'button', buttonId: 'ask', label: 'x' })
await settle()
check('ask falls back to the raising page Session', steered[1]?.id, 'session-other')
Date.now = originalNow

// timeout
result = await postJson('/approval-intercept/notice', { sessionId: 'session-B', toolName: 'request_approval', reason: 'r5', callId: 'call-5' })
const timeoutId = result.body.id
notices.get(timeoutId).resolve({ noticeId: timeoutId, action: 'timeout' })
await settle()
check('timeout is polled as timeout', (await getJson(`/approval-intercept/notice?id=${encodeURIComponent(timeoutId)}`)).body.state, 'timeout')

// dismiss
result = await postJson('/approval-intercept/notice', { sessionId: 'session-B', toolName: 'request_approval', reason: 'r6', callId: 'call-6' })
const dismissId = result.body.id
result = await postJson('/approval-intercept/dismiss', { id: dismissId })
check('dismiss accepted', result.status, 200)
check('dismiss withdrew the notice', notices.has(dismissId), false)
check('dismiss state', (await getJson(`/approval-intercept/notice?id=${encodeURIComponent(dismissId)}`)).body.state, 'dismissed')

result = await getJson('/approval-intercept/notice?id=missing')
check('unknown notice is 404', result.status, 404)

// ---- Connection admission (0.2.x requestRejection and 0.3.x admit) ------
connectionStub = { requestRejection: () => 401 }
check('legacy requestRejection guards the token route', (await getJson('/approval-intercept/token')).status, 401)
check('legacy requestRejection guards a read', (await getJson(`/approval-intercept/notice?id=${encodeURIComponent(firstNoticeId)}`)).status, 401)
connectionStub = { requestRejection: () => 403 }
check('legacy requestRejection guards a write', (await postJson('/approval-intercept/presence', { pageId: 'p' })).status, 403)

connectionStub = { admit: () => ({ rejection: 401 }) }
check('admit rejection guards the token route', (await getJson('/approval-intercept/token')).status, 401)
check('admit rejection guards a read', (await getJson(`/approval-intercept/notice?id=${encodeURIComponent(firstNoticeId)}`)).status, 401)
connectionStub = { admit: () => ({ rejection: 503 }) }
check('admit 503 is forwarded', (await getJson('/approval-intercept/token')).status, 503)

connectionStub = { admit: () => ({ peer: { id: 'owner' } }) }
check('admit peer admits the token route', (await getJson('/approval-intercept/token')).status, 200)
check('admit peer does not bypass the write token',
  (await postJson('/approval-intercept/presence', { pageId: 'p' }, { 'x-dsh-approval-intercept': '' })).status, 403)

connectionStub = { admit: () => ({ peer: { id: 'owner' } }), requestRejection: () => 403 }
check('admit takes precedence over requestRejection', (await getJson('/approval-intercept/token')).status, 200)

connectionStub = { admit: () => { throw new Error('admission exploded') } }
check('throwing admit fails closed with 403', (await getJson('/approval-intercept/token')).status, 403)
connectionStub = { admit: () => null }
check('malformed admit result fails closed with 403', (await getJson('/approval-intercept/token')).status, 403)
connectionStub = {}
check('service with neither admission API fails closed with 503', (await getJson('/approval-intercept/token')).status, 503)

connectionStub = undefined
check('no Connection service falls back to the local checks', (await getJson('/approval-intercept/token')).status, 200)

check('warnings are not raised for normal flow', warnings.length, 0)
console.log(`\nall ${checks.length} checks passed`)
