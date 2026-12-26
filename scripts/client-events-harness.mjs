/**
 * Offline harness for the event-driven notice transport:
 * `node scripts/client-events-harness.mjs`.
 *
 * Loads the browser module with a fake EventSource and drives the notice
 * lifecycle through `/dsh-notice/events` frames only. It proves that the
 * steady state reads no notice state, that a settling frame triggers exactly
 * one on-demand read, and that a permanently failed stream falls back to the
 * bounded poll used by pages without EventSource.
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
const EVENTS_PATH = '/dsh-notice/events'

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

const flush = async () => { for (let i = 0; i < 80; i += 1) await Promise.resolve() }

const calls = []
let states = []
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
  calls.push({ url: String(url), method })
  if (url === TOKEN_PATH) return response({ token: 'test-token' })
  if (url === PRESENCE_PATH) return response({ ok: true })
  if (url === NOTICE_PATH && method === 'POST') {
    noticeSequence += 1
    return response({ id: `notice-${noticeSequence}` })
  }
  if (String(url).startsWith(`${NOTICE_PATH}?`)) return response({ state: states.shift() ?? 'pending' })
  if (String(url).startsWith('/approval-intercept/dismiss')) return response({ ok: true })
  return response({ error: 'unexpected request' }, 404)
}

/** Minimal EventSource stand-in: the test drives frames and failures by hand. */
class FakeEventSource {
  static instances = []
  constructor(url, options) {
    this.url = String(url)
    this.options = options
    this.readyState = 1
    this.closed = false
    this.onmessage = null
    this.onerror = null
    FakeEventSource.instances.push(this)
  }
  close() {
    this.closed = true
    this.readyState = 2
  }
  emit(notices) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify({ notices, openRequest: null, settings: {} }) })
  }
  fail(readyState) {
    this.readyState = readyState
    if (this.onerror) this.onerror({})
  }
}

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

function makePending(key, sessionId = 'session-B') {
  const pending = {
    key,
    kind: 'approval',
    sessionId,
    toolName: 'request_approval',
    reason: '需要审批',
    answerable: true,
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

let registration
const sandbox = {
  window: {
    __ModuleLoader__: { load: (value) => { registration = value } },
    EventSource: FakeEventSource,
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

let effectDisposer
const STATUS_NEW = 'uiSession:sessionStatus'
const STATUS_OLD = 'uiSession.sessionStatus'
let statusProvided = false
const injectCalls = []
const injectCallbacks = []
const provideStatus = (callback) => {
  callback({ [STATUS_NEW]: sessionStatus, get: (name) => (name === STATUS_NEW ? sessionStatus : undefined) })
}
// 0.4.0-alpha.1 shape: no sessionStatus property on uiSession; the associate
// service is reached through ctx.get('uiSession:sessionStatus') / ctx.inject.
const ctx = {
  sessions: { list: sessionsList },
  uiSession: {},
  effect(fn) {
    effectDisposer = fn()
    return effectDisposer
  },
  get(name) {
    return statusProvided && name === STATUS_NEW ? sessionStatus : undefined
  },
  inject(deps, callback) {
    injectCalls.push([...deps])
    injectCallbacks.push({ deps: [...deps], callback })
    if (statusProvided && deps.includes(STATUS_NEW)) provideStatus(callback)
    return () => {}
  },
}

const checks = []
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  checks.push(label)
  console.log(`ok  ${label} = ${JSON.stringify(actual)}`)
}

const noticeCalls = () => calls.filter((call) => call.url === NOTICE_PATH && call.method === 'POST')
const stateReads = () => calls.filter((call) => call.url.startsWith(`${NOTICE_PATH}?`))
const liveStream = () => FakeEventSource.instances.filter((stream) => !stream.closed).at(-1) ?? null

const dispose = () => { effectDisposer?.() }
plugin.apply(ctx)
await flush()

check('apply opens no event stream before a notice exists', FakeEventSource.instances.length, 0)
check('client marker starts idle', sandbox.window.__APPROVAL_INTERCEPT__.noticeEvents, 'idle')
check('status waits for the associate service', sandbox.window.__APPROVAL_INTERCEPT__.status, false)
check('inject waits for the 0.4.0 associate key first', injectCalls[0], [STATUS_NEW])
check('inject keeps the legacy associate key as fallback', injectCalls[1], [STATUS_OLD])
// Provide the 0.4.0-alpha.1 associate key and fire its inject callback only.
statusProvided = true
for (const entry of injectCallbacks) {
  if (entry.deps.includes(STATUS_NEW)) provideStatus(entry.callback)
}
await flush()
check('status attaches through the 0.4.0 associate key', sandbox.window.__APPROVAL_INTERCEPT__.status, true)
check('status source names the new inject key', sandbox.window.__APPROVAL_INTERCEPT__.statusSource, `inject:${STATUS_NEW}`)

// 1. Raising a notice opens one stream; steady state reads nothing.
const first = makePending('approval:1')
publish([first])
tick(900)
await flush()
check('notice raised', noticeCalls().length, 1)
check('event stream opened', FakeEventSource.instances.length, 1)
check('stream targets the notice events route', FakeEventSource.instances[0].url, EVENTS_PATH)
check('stream sends credentials', FakeEventSource.instances[0].options.withCredentials, true)
check('marker reports the open stream', sandbox.window.__APPROVAL_INTERCEPT__.noticeEvents, 'open')
tick(10_000)
await flush()
check('steady state reads no notice state', stateReads().length, 0)

// 2. A frame that still lists the notice changes nothing.
liveStream().emit([{ id: 'notice-1' }])
await flush()
check('listing frame reads no state', stateReads().length, 0)

// 3. The notice leaving the list triggers one on-demand read and the relay.
states = ['allow']
liveStream().emit([])
await flush()
check('settling frame reads the Host state once', stateReads().length, 1)
check('allow reached the card', first.answers, ['allowed-once'])
check('stream closed after the last notice', FakeEventSource.instances[0].closed, true)
check('marker returns to idle', sandbox.window.__APPROVAL_INTERCEPT__.noticeEvents, 'idle')

// 4. Deny relays the same way.
const second = makePending('approval:2')
publish([second])
tick(900)
await flush()
states = ['deny']
liveStream().emit([])
await flush()
check('deny reached the card', second.answers, ['rejected'])

// 5. Ask settles without answering and suppresses a re-raise.
const third = makePending('approval:3')
publish([third])
tick(900)
await flush()
states = ['ask']
liveStream().emit([])
await flush()
check('ask leaves the card unanswered', third.answers, [])
const noticesBeforeAskRescan = noticeCalls().length
publish([third])
tick(900)
await flush()
check('asked notice is not raised again', noticeCalls().length, noticesBeforeAskRescan)
check('no stream for a suppressed notice', liveStream(), null)

// 6. A transient error keeps the stream (EventSource reconnects); a later frame settles.
const fourth = makePending('approval:4')
publish([fourth])
tick(900)
await flush()
const stream4 = liveStream()
check('fourth notice has a stream', stream4 !== null, true)
stream4.fail(0)
await flush()
check('transient error schedules no poll', stateReads().length, 3)
states = ['dismissed']
stream4.emit([])
await flush()
check('a frame after a transient error settles', stateReads().length, 4)
check('dismissed leaves the card unanswered', fourth.answers, [])

// 7. A permanent failure (CLOSED) falls back to the bounded poll.
const fifth = makePending('approval:5')
publish([fifth])
tick(900)
await flush()
const stream5 = liveStream()
stream5.fail(2)
await flush()
check('permanent failure reports fallback mode', sandbox.window.__APPROVAL_INTERCEPT__.noticeEvents, 'fallback')
states = ['timeout']
tick(700)
await flush()
check('fallback poll reads the Host state', stateReads().length, 5)
check('fallback timeout leaves the card unanswered', fifth.answers, [])
check('fallback stream is gone', liveStream(), null)

// 8. Disposal in fallback mode clears every timer.
const sixth = makePending('approval:6')
publish([sixth])
tick(900)
await flush()
check('fallback notice scheduled its poll', timers.size > 0, true)
dispose()
await flush()
check('dispose cleared every timer', timers.size, 0)

console.log(`\nall ${checks.length} checks passed`)
