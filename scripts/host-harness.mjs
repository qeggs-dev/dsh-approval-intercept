/**
 * Offline harness for the approval-intercept Host half.
 *
 * Builds a fake Cordis context (notice, web server, events, logger), then drives
 * the registered routes and approval listener through the paths that matter:
 * no page (delegate), a page on another Session (notice), allow, reject,
 * default-card hand-off, timeout, abort, subagent skip, and the fallbacks.
 */

// Offline harness for the approval-intercept Host half: `node scripts/host-harness.mjs`.
import { Readable } from 'node:stream'
import { apply } from '../index.js'

const routes = new Map()
const listeners = []
let noticeSequence = 0
const notices = new Map()

const ctx = {
  logger: { warn() {}, info() {} },
  webServer: {
    getOrigin: () => 'http://127.0.0.1:6641',
    register({ path, handler }) {
      routes.set(path, handler)
      return () => routes.delete(path)
    },
  },
  effect(fn) {
    const dispose = fn()
    return () => { if (typeof dispose === 'function') dispose() }
  },
  on(name, listener, options) {
    listeners.push({ name, listener, options })
    return () => {}
  },
  get() { return undefined },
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
      record.resolve({ noticeId: id, action: 'cancelled', reason: 'dismissed-by-caller' })
      return true
    },
  },
}

apply(ctx)

const approval = listeners.find((entry) => entry.name === 'approval/request')
if (approval === undefined) throw new Error('no approval listener registered')
if (approval.options?.prepend !== true) throw new Error('listener is not prepended')

const settle = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve() }

const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  console.log(`ok  ${label} = ${JSON.stringify(actual)}`)
}

const latestNotice = () => [...notices.values()].at(-1)

async function getJson(path) {
  const handler = routes.get(path)
  const res = { status: 0, writeHead(status) { this.status = status }, end(payload) { this.payload = payload } }
  handler({ method: 'GET', headers: {} }, res)
  return JSON.parse(res.payload)
}

const token = (await getJson('/approval-intercept/token')).token

async function report(pageId, sessionId, visible = true) {
  const handler = routes.get('/approval-intercept/presence')
  const req = Readable.from([Buffer.from(JSON.stringify({ pageId, sessionId, visible }), 'utf8')])
  req.method = 'POST'
  req.headers = { origin: 'http://127.0.0.1:6641', 'x-dsh-approval-intercept': token }
  const res = {
    status: 0,
    writeHead(status) { this.status = status; return this },
    end(payload) { this.payload = payload ?? '' },
  }
  await handler(req, res)
  if (res.status !== 200) throw new Error(`presence report failed: ${String(res.status)} ${String(res.payload)}`)
}

function requestOf(sessionId, extra = {}) {
  return {
    agent: { id: sessionId, session: { id: sessionId, header: { origin: 'main' } } },
    toolName: 'request_approval',
    reason: 'test harness',
    ...extra,
  }
}

let delegated = 0
const next = async () => { delegated += 1; return 'unavailable' }

/** Start one request and give the listener a beat to raise its notice. */
async function start(sessionId, extra = {}) {
  const outcome = approval.listener(requestOf(sessionId, extra), next)
  const settled = Promise.resolve(outcome).then((value) => ({ value }))
  await settle()
  return { outcome: settled }
}

/** Resolve the newest notice and read the approval outcome. */
async function answer(started, result) {
  const record = latestNotice()
  if (record === undefined) throw new Error('no notice was raised')
  notices.delete(record.id)
  record.resolve({ noticeId: record.id, ...result })
  return (await started.outcome).value
}

// 1. No page has reported: delegate to the official card.
check('no page delegates', await approval.listener(requestOf('session-B'), next), 'unavailable')
check('no notice raised', notices.size, 0)

// 2. A page reports Session A: a request from B is claimed by a notice.
await report('page-1', 'session-A')
let started = await start('session-B')
const record = latestNotice()
check('one notice raised', notices.size, 1)
check('notice title names the tool', record.options.title, '审批请求：request_approval')
check('notice actions', record.options.actions.map((action) => action.id), ['allow', 'deny', 'card'])
check('notice timeout', record.options.timeout, 120)
check('notice carries no sessionId', record.options.sessionId, undefined)
check('notice body leads with the description', record.options.notice.startsWith('描述：'), true)
check('notice body carries the reason', record.options.notice.includes('test harness'), true)
check('allow resolves allowed-once', await answer(started, { action: 'button', buttonId: 'allow', label: 'x' }), 'allowed-once')

// 3. Reject button.
started = await start('session-B')
check('reject resolves rejected', await answer(started, { action: 'button', buttonId: 'deny', label: 'x' }), 'rejected')

// 4. Default-card button: delegate and hand off an open request.
started = await start('session-B')
check('card button delegates', await answer(started, { action: 'button', buttonId: 'card', label: 'x' }), 'unavailable')
const open = (await getJson('/approval-intercept/state')).open
check('open hand-off targets the Session', open?.sessionId, 'session-B')
check('open hand-off has a sequence', typeof open?.seq === 'number' && open.seq >= 1, true)

// 5. Timeout delegates without moving the user's view.
started = await start('session-B')
check('timeout delegates', await answer(started, { action: 'timeout' }), 'unavailable')
check('timeout does not request navigation', (await getJson('/approval-intercept/state')).open?.seq, open.seq)

// 6. Body click (opened) delegates and requests navigation.
started = await start('session-B')
check('opened delegates', await answer(started, { action: 'opened' }), 'unavailable')
check('opened requests navigation', (await getJson('/approval-intercept/state')).open?.seq, open.seq + 1)

// 7. Dismiss delegates without moving the user's view.
started = await start('session-B')
check('dismiss delegates', await answer(started, { action: 'dismissed' }), 'unavailable')
check('dismiss does not request navigation', (await getJson('/approval-intercept/state')).open?.seq, open.seq + 1)

// 8. Abort withdraws the notice and answers cancelled.
const controller = new AbortController()
started = await start('session-B', { signal: controller.signal })
check('abort raised a notice first', notices.size, 1)
controller.abort()
check('abort resolves cancelled', (await started.outcome).value, 'cancelled')
check('abort withdrew the notice', notices.size, 0)

// 9. Subagent Sessions are left to subagent-access.
const subagentRequest = requestOf('session-C')
subagentRequest.agent.session.header.origin = 'subagent'
check('subagent delegates', await approval.listener(subagentRequest, next), 'unavailable')

// 10. Watching the requesting Session returns to the official card.
await report('page-1', 'session-B')
check('watched Session delegates', await approval.listener(requestOf('session-B'), next), 'unavailable')
check('no notice for a watched Session', notices.size, 0)

// 11. A hidden page does not count as watching.
await report('page-1', 'session-B', false)
started = await start('session-B')
check('hidden page intercepts', notices.size, 1)
check('hidden page deny', await answer(started, { action: 'button', buttonId: 'deny', label: 'x' }), 'rejected')

// 12. The home screen (empty Session id) intercepts: no column shows any Session.
await report('page-1', '')
started = await start('session-B')
check('home screen intercepts', notices.size, 1)
check('home screen allow', await answer(started, { action: 'button', buttonId: 'allow', label: 'x' }), 'allowed-once')

// 13. An expired page report stops counting: back to delegating.
await new Promise((resolve) => setTimeout(resolve, 5))
const originalNow = Date.now
Date.now = () => originalNow() + 60_000
check('expired presence delegates', await approval.listener(requestOf('session-B'), next), 'unavailable')
Date.now = originalNow

// 14. A bad token is refused.
{
  const handler = routes.get('/approval-intercept/presence')
  const req = Readable.from([Buffer.from(JSON.stringify({ pageId: 'x', sessionId: '' }), 'utf8')])
  req.method = 'POST'
  req.headers = { origin: 'http://127.0.0.1:6641', 'x-dsh-approval-intercept': 'wrong' }
  const res = { status: 0, writeHead(status) { this.status = status; return this }, end() {} }
  await handler(req, res)
  check('bad token refused', res.status, 403)
}

// 15. A foreign Origin is refused.
{
  const handler = routes.get('/approval-intercept/presence')
  const req = Readable.from([Buffer.from(JSON.stringify({ pageId: 'x', sessionId: '' }), 'utf8')])
  req.method = 'POST'
  req.headers = { origin: 'https://evil.example', 'x-dsh-approval-intercept': token }
  const res = { status: 0, writeHead(status) { this.status = status; return this }, end() {} }
  await handler(req, res)
  check('foreign origin refused', res.status, 403)
}

check('next() was used for every delegation', delegated >= 7, true)
console.log('\nall checks passed')
