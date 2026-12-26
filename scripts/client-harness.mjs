/**
 * Offline harness for the approval-intercept Client half:
 * `node scripts/client-harness.mjs`.
 *
 * Loads the browser module in a `node:vm` sandbox with a scripted fetch, a
 * fake Session UI (pending approval cards), and a manual timer queue, then
 * drives the notice lifecycle: card first, notice later, allow/reject relayed
 * to the same card, ask/timeout left to the card, and external resolution.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

const TOKEN_PATH = '/approval-intercept/token'
const PRESENCE_PATH = '/approval-intercept/presence'
const NOTICE_PATH = '/approval-intercept/notice'
const DISMISS_PATH = '/approval-intercept/dismiss'

// ---- manual scheduler ---------------------------------------------------
let clock = 0
let timerSequence = 0
const timers = new Map()

function schedule(fn, ms, interval) {
  timerSequence += 1
  const id = timerSequence
  timers.set(id, { fn, at: clock + Math.max(0, Number(ms) || 0), interval })
  return id
}

function tick(ms) {
  const target = clock + ms
  for (;;) {
    let nextId = 0
    let nextAt = Infinity
    for (const [id, timer] of timers) {
      if (timer.at <= target && timer.at < nextAt) {
        nextAt = timer.at
        nextId = id
      }
    }
    if (nextId === 0) break
    const timer = timers.get(nextId)
    clock = timer.at
    if (timer.interval > 0) timer.at = clock + timer.interval
    else timers.delete(nextId)
    timer.fn()
  }
  clock = target
}

const flush = async () => { for (let i = 0; i < 60; i += 1) await Promise.resolve() }

// ---- scripted fetch -----------------------------------------------------
const calls = []
let pollStates = []
let noticeSequence = 0

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload },
  }
}

async function fetchStub(url, options = {}) {
  const method = options.method ?? 'GET'
  calls.push({ url: String(url), method, body: options.body })
  if (url === TOKEN_PATH) return response({ token: 'test-token' })
  if (url === PRESENCE_PATH) return response({ ok: true })
  if (url === NOTICE_PATH && method === 'POST') {
    noticeSequence += 1
    return response({ id: `notice-${noticeSequence}` })
  }
  if (String(url).startsWith(`${NOTICE_PATH}?`)) return response({ state: pollStates.shift() ?? 'pending' })
  if (url === DISMISS_PATH) return response({ ok: true })
  return response({ error: 'unexpected request' }, 404)
}

// ---- fake Session UI ----------------------------------------------------
function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

const sessionsList = observable({
  byId: {
    'session-main': { id: 'session-main', retainedBy: { mainView: 1 } },
    'session-B': { id: 'session-B', retainedBy: {} },
  },
})
const sessionStatus = observable(new Map())

function makePending(key, options = {}) {
  const pending = {
    key,
    kind: 'approval',
    sessionId: options.sessionId ?? 'session-B',
    toolName: options.toolName ?? 'request_approval',
    reason: options.reason ?? '需要审批',
    callId: options.callId,
    answerable: options.answerable !== false,
    answers: [],
    async answer(outcome) {
      if (!pending.answerable) throw new Error('already settled')
      pending.answerable = false
      pending.answers.push(outcome)
    },
  }
  return pending
}

function publish(pendings) {
  const map = new Map()
  for (const pending of pendings) {
    map.set(pending.sessionId, { running: false, pendingInteraction: pending, completionUnread: false })
  }
  sessionStatus.set(map)
}

// ---- load the browser module -------------------------------------------
let registration
const sandbox = {
  window: {
    __ModuleLoader__: { load: (value) => { registration = value } },
    setTimeout: (fn, ms) => schedule(fn, ms, 0),
    clearTimeout: (id) => { timers.delete(id) },
    setInterval: (fn, ms) => schedule(fn, ms, ms),
    clearInterval: (id) => { timers.delete(id) },
  },
  document: {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  },
  crypto: { randomUUID: () => `uuid-${String(++timerSequence)}` },
  fetch: fetchStub,
  console,
  Math,
  Date,
  JSON,
  URL,
  encodeURIComponent,
}
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'client.js' })

if (registration === undefined) throw new Error('client module did not register')
const plugin = registration.factory(() => {})
if (!Array.isArray(plugin.inject) || !plugin.inject.includes('uiSession')) throw new Error('client plugin does not inject uiSession')

let effectDisposer
const ctx = {
  sessions: { list: sessionsList },
  uiSession: { sessionStatus },
  effect(fn) {
    effectDisposer = fn()
    return effectDisposer
  },
  get() { return undefined },
}

const checks = []
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  checks.push(label)
  console.log(`ok  ${label} = ${JSON.stringify(actual)}`)
}

const noticeCalls = () => calls.filter((call) => call.url === NOTICE_PATH && call.method === 'POST')
const dismissCalls = () => calls.filter((call) => call.url === DISMISS_PATH)
const presenceCalls = () => calls.filter((call) => call.url === PRESENCE_PATH)

const dispose = () => { effectDisposer?.() }
plugin.apply(ctx)
await flush()

// Initial presence report (token + presence).
check('initial token fetch', calls.some((call) => call.url === TOKEN_PATH), true)
check('initial presence report', presenceCalls().some((call) => JSON.parse(call.body).sessionId === 'session-main'), true)
check('status attached through the 0.2.x/0.3.x property', sandbox.window.__APPROVAL_INTERCEPT__.statusSource, 'property')

// 1. A card in another Session is not noticed immediately.
const first = makePending('approval:1', { reason: '删除临时目录' })
publish([first])
await flush()
check('no notice before the card has rendered', noticeCalls().length, 0)

// 2. After the render delay the Host is asked for a companion notice.
tick(900)
await flush()
check('notice requested after the delay', noticeCalls().length, 1)
const firstPayload = JSON.parse(noticeCalls()[0].body)
check('notice payload names the card Session', firstPayload.sessionId, 'session-B')
check('notice payload names the tool', firstPayload.toolName, 'request_approval')
check('notice payload quotes the reason', firstPayload.reason, '删除临时目录')
check('notice payload carries the current Session', firstPayload.currentSessionId, 'session-main')

// 3. Allow in the notice answers that same card.
pollStates = ['allow']
tick(700)
await flush()
check('allow reached the card', first.answers, ['allowed-once'])

// 4. Reject.
const second = makePending('approval:2', { callId: 'call-2' })
publish([second])
await flush()
tick(900)
await flush()
pollStates = ['deny']
tick(700)
await flush()
check('reject reached the card', second.answers, ['rejected'])

// 5. Ask leaves the card unanswered.
const third = makePending('approval:3')
publish([third])
await flush()
tick(900)
await flush()
pollStates = ['ask']
tick(700)
await flush()
check('ask does not answer the card', third.answers, [])
check('ask keeps the card answerable', third.answerable, true)
// 5b. The asked-away notice must not come back while the card stays pending.
sessionsList.set(sessionsList.getSnapshot())
await flush()
tick(900)
await flush()
check('asked notice is not re-raised', noticeCalls().length, 3)

// 6. Timeout leaves the card unanswered.
const fourth = makePending('approval:4')
publish([fourth])
await flush()
tick(900)
await flush()
pollStates = ['timeout']
tick(700)
await flush()
check('timeout does not answer the card', fourth.answers, [])
// 6b. A timed-out notice must not come back while the card stays pending.
sessionsList.set(sessionsList.getSnapshot())
await flush()
tick(900)
await flush()
check('timed-out notice is not re-raised', noticeCalls().length, 4)

// 7. A card in the main Session raises no notice.
const fifth = makePending('approval:5', { sessionId: 'session-main' })
publish([fifth])
await flush()
tick(900)
await flush()
check('main Session card raises no notice', noticeCalls().length, 4)

// 8. An already-settled card raises no notice.
const sixth = makePending('approval:6', { answerable: false })
publish([sixth])
await flush()
tick(900)
await flush()
check('settled card raises no notice', noticeCalls().length, 4)

// 9. Answering the card elsewhere withdraws its notice.
const seventh = makePending('approval:7')
publish([seventh])
await flush()
tick(900)
await flush()
check('background card requested a notice', noticeCalls().length, 5)
const requestedId = `notice-${String(noticeSequence)}`
publish([])
await flush()
check('external resolution withdraws the notice', dismissCalls().length, 1)
check('withdrawal names the notice', JSON.parse(dismissCalls()[0].body).id, requestedId)

// 10. Switching to the card's Session cancels the pending notice.
const eighth = makePending('approval:8')
publish([eighth])
sessionsList.set({ byId: { 'session-main': { id: 'session-main', retainedBy: {} }, 'session-B': { id: 'session-B', retainedBy: { mainView: 1 } } } })
await flush()
tick(900)
await flush()
check('switching to the card cancels the notice', noticeCalls().length, 5)
check('switching reports the new current Session', presenceCalls().some((call) => JSON.parse(call.body).sessionId === 'session-B'), true)

// 11. A new pending card in the background still works after the switch.
const ninth = makePending('approval:9', { sessionId: 'session-other' })
const other = { id: 'session-other', retainedBy: {} }
const list = sessionsList.getSnapshot()
sessionsList.set({ byId: { ...list.byId, 'session-other': other } })
publish([ninth])
await flush()
tick(900)
await flush()
check('new background card raises a notice', noticeCalls().length, 6)

// 12. An ignored notice stays gone while its card remains pending.
const ignored = makePending('approval:10', { sessionId: 'session-other' })
publish([ignored])
await flush()
tick(900)
await flush()
const ignoredRaised = noticeCalls().length
check('ignored candidate raised a notice', ignoredRaised, 7)
pollStates = ['dismissed']
tick(700)
await flush()
check('ignored notice keeps the card pending', ignored.answers, [])
sessionsList.set(sessionsList.getSnapshot())
await flush()
tick(900)
await flush()
check('ignored notice is not re-raised', noticeCalls().length, ignoredRaised)

// 13. Disposal clears timers and jobs.
dispose()
await flush()
check('dispose cleared every timer', timers.size, 0)

console.log(`\nall ${checks.length} checks passed`)
