/**
 * `@local/approval-intercept` — Host half.
 *
 * The official approval card is rendered by the Web UI into the requesting
 * Session's own conversation column. When that Session is not the one the user
 * is looking at, the card waits in a column nobody is watching and the turn
 * looks stuck.
 *
 * This half never claims the approval request: the official answerer keeps it,
 * so the card is always displayed first. The Client half watches the Session UI
 * for a live approval card whose Session is outside the main view and asks this
 * half for a notice; the notice's allow/reject buttons answer that same card.
 *
 * The third action ("Ask here") sends the request's short description to the
 * Session the user is currently viewing, as an ordinary user-role message, so
 * that Session's AI can explain what the pending request means. Delivery uses
 * `agent.steer`: it wakes an idle Session and reaches a running one at its next
 * step boundary, so the question is admitted to context mid-turn too.
 *
 * @module @local/approval-intercept
 */

import { randomUUID } from 'node:crypto'

/** Cordis plugin name. */
export const name = 'approval-intercept'

/** Host services this package needs. */
export const inject = ['notice', 'webServer', 'agents']

/** Same-origin token endpoint read by the Client before it may call a write route. */
const TOKEN_PATH = '/approval-intercept/token'
/** Presence reports posted by the Client half. */
const PRESENCE_PATH = '/approval-intercept/presence'
/** Create one approval notice (POST) and read its outcome (GET). */
const NOTICE_PATH = '/approval-intercept/notice'
/** Withdraw one notice whose approval was answered or cancelled elsewhere. */
const DISMISS_PATH = '/approval-intercept/dismiss'

/** Upper bound on one request body; payloads are tiny. */
const MAX_BODY_BYTES = 16 * 1024
/** How long one page's presence report stays valid without a heartbeat. */
const PRESENCE_TTL_MS = 30_000
/** Notice lifetime; after this the card stays the only surface. */
const NOTICE_TIMEOUT_SECONDS = 120
/** How long a resolved notice stays queryable by its Client. */
const NOTICE_RETAIN_MS = 5 * 60_000
/** Longest request reason kept in the card body. */
const MAX_REASON_CHARS = 400
/** Longest request reason quoted to the asked Session's model. */
const MAX_QUESTION_REASON_CHARS = 600
/** Longest Session title kept in the card footer. */
const MAX_TITLE_CHARS = 120

/**
 * Read one request body as UTF-8 text, bounded.
 *
 * @param {import('node:http').IncomingMessage} req - the request.
 * @returns {Promise<string>} the decoded body.
 * @throws when the body exceeds {@link MAX_BODY_BYTES}.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Send one JSON response.
 *
 * @param {import('node:http').ServerResponse} res - the response.
 * @param {number} status - HTTP status code.
 * @param {object} payload - JSON body.
 */
function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/**
 * Trim one free-text value and cap its length.
 *
 * @param {unknown} value - candidate text.
 * @param {number} limit - maximum characters kept.
 * @returns {string} the normalized text.
 */
function clip(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…`
}

/**
 * Describe one error without leaking a stack into the card or the log line.
 *
 * @param {unknown} error - thrown value.
 * @returns {string} message text.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a Session title out of one projection-values record.
 *
 * @param {unknown} values - projection values keyed by projection name.
 * @returns {string} the title, or an empty string.
 */
function titleFromValues(values) {
  if (values === null || typeof values !== 'object') return ''
  const raw = values.title
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  if (raw !== null && typeof raw === 'object') {
    for (const key of ['val', 'value', 'title']) {
      const inner = raw[key]
      if (typeof inner === 'string' && inner.trim() !== '') return inner.trim()
    }
  }
  return ''
}

/**
 * Render the notice body for one displayed approval card.
 *
 * The card caps its body at about six lines and scrolls beyond that, so the
 * body leads with the requester's own description.
 *
 * @param {{ reason: string }} spec - request facts.
 * @returns {string} the card body.
 */
export function noticeBody(spec) {
  const reason = spec.reason === '' ? '（请求没有说明原因）' : spec.reason
  return [
    `描述：${reason}`,
    '点「在当前会话询问」可以让当前会话的 AI 解释这次请求。',
  ].join('\n')
}

/**
 * Stable identity of one approval request, used to deduplicate notices raised
 * by several pages that all hold the same pending card.
 *
 * @param {{ sessionId: string, callId?: string, toolName: string, reason?: string }} spec - request facts.
 * @returns {string} the identity string.
 */
export function approvalIdentity(spec) {
  return [spec.sessionId, spec.callId ?? '', spec.toolName, spec.reason ?? ''].join('\u0000')
}

/**
 * Render the question sent into the Session the user is viewing.
 *
 * Model-facing text is English; the user's own description is quoted verbatim.
 *
 * @param {{ sessionId: string, sessionTitle: string, toolName: string, reason: string }} spec - request facts.
 * @returns {string} the message text.
 */
export function approvalQuestionText(spec) {
  const reason = spec.reason === '' ? 'the requester stated no reason' : clip(spec.reason, MAX_QUESTION_REASON_CHARS)
  const title = spec.sessionTitle === '' || spec.sessionTitle === spec.sessionId
    ? spec.sessionId
    : `"${spec.sessionTitle}" (${spec.sessionId})`
  return [
    '<approval_question>',
    'The user is looking at this Session and asked you about a pending approval in another Session.',
    `Pending Session: ${title}`,
    `Tool: ${spec.toolName}`,
    `Request reason: ${reason}`,
    'The user is unsure what this request means. Explain what the request would do, why that Session is asking for it, the likely impact or risk, and how the user should decide. The user answers it themselves in that Session; do not claim it was approved or rejected.',
    '</approval_question>',
  ].join('\n')
}

/**
 * Choose the Session that should receive the question.
 *
 * The most recently visible page's main Session wins; without a live page the
 * raising page's own current Session is the fallback. Empty ids are ignored.
 *
 * @param {Iterable<{ sessionId: string, visible: boolean, at: number }>} records - presence records.
 * @param {string} fallbackSessionId - the raising page's main Session, if any.
 * @param {number} now - current epoch milliseconds.
 * @param {number} ttl - presence validity window.
 * @returns {string} the target Session id, or an empty string.
 */
export function pickAskTarget(records, fallbackSessionId, now, ttl = PRESENCE_TTL_MS) {
  let best = ''
  let bestAt = Number.NEGATIVE_INFINITY
  for (const record of records) {
    if (record.visible !== true) continue
    if (record.sessionId === '') continue
    if (now - record.at > ttl) continue
    if (record.at > bestAt) {
      bestAt = record.at
      best = record.sessionId
    }
  }
  if (best !== '') return best
  return typeof fallbackSessionId === 'string' ? fallbackSessionId.trim() : ''
}

/**
 * Accept an Origin the desktop page, this listener, or a non-http scheme names.
 *
 * @param {string | undefined} origin - the request Origin header.
 * @param {string | undefined} webOrigin - the listener's own origin.
 * @returns {boolean} whether the request may proceed.
 */
export function originAllowed(origin, webOrigin) {
  if (origin === undefined || origin === '') return true
  if (origin === 'null') return true
  if (origin === 'dsh-app://app') return true
  if (webOrigin !== undefined && origin === webOrigin) return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
  } catch {
    return false
  }
  return false
}

/**
 * Apply the plugin: presence transport, notice lifecycle, and the ask action.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context with the notice, web-server, and agent services.
 */
export function apply(ctx) {
  const token = randomUUID()
  const webOrigin = ctx.webServer.getOrigin()

  /** pageId → { sessionId, visible, at }; a page that stopped reporting expires. */
  const presence = new Map()
  /** notice id → { state, key, details, at }. */
  const notices = new Map()
  /** approval identity → pending notice id. */
  const byKey = new Map()

  /**
   * Resolve the deployment's browser admission for one request.
   *
   * DSH 0.3.0 replaced `requestRejection` with `admit(request)`, which returns
   * `{ rejection: 401 | 403 | 503 }` or `{ peer }`. Probe `admit` first and keep
   * the older method as the fallback, so one build works on both generations.
   * A service that exposes neither API is reported as unusable instead of
   * silently falling back to the weaker local checks.
   *
   * @param {import('node:http').IncomingMessage} req - the request.
   * @returns {{ mode: 'enforced', rejection: number | undefined } | { mode: 'absent' } | { mode: 'unusable' }}
   *   the admission decision, or why no decision could be made.
   */
  function admissionOf(req) {
    const connection = ctx.get('connection')
    if (connection === undefined) return { mode: 'absent' }
    try {
      if (typeof connection.admit === 'function') {
        const admission = connection.admit(req)
        if (admission === null || typeof admission !== 'object') {
          return { mode: 'enforced', rejection: 403 }
        }
        return { mode: 'enforced', rejection: admission.rejection }
      }
      if (typeof connection.requestRejection === 'function') {
        return { mode: 'enforced', rejection: connection.requestRejection(req) }
      }
    } catch {
      return { mode: 'enforced', rejection: 403 }
    }
    return { mode: 'unusable' }
  }

  /**
   * Require the deployment's admission, then the process token on writes.
   *
   * @param {import('node:http').IncomingMessage} req - the request.
   * @param {import('node:http').ServerResponse} res - the response.
   * @param {boolean} write - whether this route changes Host state.
   * @returns {boolean} whether the response was already written.
   */
  function denyUnshared(req, res, write) {
    const admission = admissionOf(req)
    if (admission.mode === 'enforced') {
      if (admission.rejection !== undefined) {
        sendJson(res, admission.rejection, { error: 'forbidden' })
        return true
      }
    } else if (admission.mode === 'unusable') {
      // The service exists but exposes neither `admit` nor `requestRejection`.
      // Refuse rather than fall back to the weaker local checks.
      sendJson(res, 503, { error: 'admission unavailable' })
      return true
    } else if (!originAllowed(req.headers.origin, webOrigin)) {
      // Without the Connection service the route keeps its own checks: Origin
      // for every route, plus the per-process token for writes.
      sendJson(res, 403, { error: 'forbidden' })
      return true
    }
    if (write && req.headers['x-dsh-approval-intercept'] !== token) {
      sendJson(res, 403, { error: 'forbidden' })
      return true
    }
    return false
  }

  /**
   * Best-effort Session title for the notice footer; falls back to the id.
   *
   * @param {string} sessionId - the requesting Session.
   * @returns {Promise<string>} a short label.
   */
  async function labelOf(sessionId) {
    const controller = ctx.get('sessionController')
    if (controller !== undefined && typeof controller.projections === 'function') {
      try {
        const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(1500) : undefined
        const value = await controller.projections({ sessionId }, signal)
        const title = titleFromValues(value?.values)
        if (title !== '') return clip(title, MAX_TITLE_CHARS)
      } catch {
        // A missing title is not an error.
      }
    }
    return sessionId
  }

  /**
   * Deliver the question into the Session the user is viewing.
   *
   * @param {{ sessionId: string, sessionTitle: string, toolName: string, reason: string, currentSessionId: string }} details - request facts.
   * @returns {Promise<void>}
   */
  async function askCurrentSession(details) {
    const target = pickAskTarget(presence.values(), details.currentSessionId, Date.now())
    if (target === '') {
      ctx.logger?.warn?.('approval-intercept: ask skipped: no current Session is visible')
      return
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: approvalQuestionText(details) }],
      // A non-user source keeps the row honest: this is a plugin-delivered
      // question triggered by the user's click, not text the user typed.
      source: { kind: 'cordis-host-runner' },
    }
    const agent = ctx.agents.get(target)
    if (agent !== undefined) {
      try {
        agent.steer(message)
        return
      } catch (error) {
        ctx.logger?.warn?.(`approval-intercept: steer into ${target} failed: ${messageOf(error)}`)
      }
    }
    const controller = ctx.get('sessionController')
    if (controller !== undefined && typeof controller.prompt === 'function') {
      try {
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: target,
          mode: 'queue',
          content: message.content,
        })
      } catch (error) {
        ctx.logger?.warn?.(`approval-intercept: prompt into ${target} failed: ${messageOf(error)}`)
      }
    }
  }

  /**
   * Translate one settled notice result into the Client's polled state.
   *
   * @param {string} id - notice id.
   * @param {object} outcome - the settled result.
   */
  function settle(id, outcome) {
    const record = notices.get(id)
    if (record === undefined) return
    if (byKey.get(record.key) === id) byKey.delete(record.key)
    const action = outcome?.action
    if (action === 'button') {
      if (outcome.buttonId === 'allow') record.state = 'allow'
      else if (outcome.buttonId === 'deny') record.state = 'deny'
      else if (outcome.buttonId === 'ask') {
        record.state = 'ask'
        void askCurrentSession(record.details)
      } else record.state = 'dismissed'
      return
    }
    if (action === 'timeout') record.state = 'timeout'
    else if (action === 'dismissed') record.state = 'dismissed'
    else record.state = 'cancelled'
  }

  /**
   * Create one notice for a displayed approval card, or reuse the live one.
   *
   * @param {{ sessionId: string, toolName: string, callId?: string, reason?: string, currentSessionId?: string }} input - request facts.
   * @returns {Promise<string>} the notice id.
   */
  async function createNotice(input) {
    const reason = clip(input.reason, MAX_REASON_CHARS)
    const key = approvalIdentity({
      sessionId: input.sessionId,
      toolName: input.toolName,
      callId: input.callId,
      reason,
    })
    const existing = byKey.get(key)
    if (existing !== undefined) {
      const record = notices.get(existing)
      if (record !== undefined && record.state === 'pending') return existing
      byKey.delete(key)
    }
    const label = await labelOf(input.sessionId)
    const details = {
      sessionId: input.sessionId,
      sessionTitle: label,
      toolName: input.toolName,
      reason,
      currentSessionId: typeof input.currentSessionId === 'string' ? input.currentSessionId.trim() : '',
    }
    const handle = ctx.notice.create({
      // The tool is the one fact that must stay visible: the title is a single
      // ellipsised line, while the body scrolls.
      title: `审批请求：${clip(input.toolName, 120) || 'unknown'}`,
      notice: noticeBody({ reason }),
      color: 'WARN',
      timeout: NOTICE_TIMEOUT_SECONDS,
      // A display label only: no `sessionId`, because a notice bound to a
      // Session also injects a follow-up message into that Session on every
      // reaction, and this notice is a companion to the card, not a decision.
      sessionTitle: label,
      actions: [
        { id: 'allow', label: '允许一次 · Allow once', variant: 'primary' },
        { id: 'deny', label: '拒绝 · Reject', variant: 'danger' },
        { id: 'ask', label: '在当前会话询问 · Ask here' },
      ],
    })
    const record = { state: 'pending', key, details, at: Date.now() }
    notices.set(handle.id, record)
    byKey.set(key, handle.id)
    const timer = setTimeout(() => {
      notices.delete(handle.id)
      if (byKey.get(key) === handle.id) byKey.delete(key)
    }, NOTICE_RETAIN_MS)
    timer.unref?.()
    handle.result.then(
      (outcome) => settle(handle.id, outcome),
      () => settle(handle.id, { action: 'cancelled' }),
    )
    return handle.id
  }

  const route = (path, handler) => ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path, handler }),
    `approval-intercept: ${path}`,
  )

  route(TOKEN_PATH, (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    if (denyUnshared(req, res, false)) return
    sendJson(res, 200, { token })
  })

  route(PRESENCE_PATH, async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (denyUnshared(req, res, true)) return
    let parsed
    try {
      const body = await readBody(req)
      parsed = JSON.parse(body.length === 0 ? '{}' : body)
    } catch {
      sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
      return
    }
    const pageId = typeof parsed?.pageId === 'string' ? parsed.pageId.trim() : ''
    if (pageId === '') {
      sendJson(res, 400, { ok: false, error: 'pageId is required' })
      return
    }
    const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : ''
    presence.set(pageId, { sessionId, visible: parsed?.visible !== false, at: Date.now() })
    sendJson(res, 200, { ok: true })
  })

  route(NOTICE_PATH, async (req, res) => {
    if (req.method === 'GET') {
      if (denyUnshared(req, res, false)) return
      const id = new URL(req.url ?? '/', 'http://domain.invalid').searchParams.get('id') ?? ''
      const record = notices.get(id)
      if (record === undefined) {
        sendJson(res, 404, { error: 'unknown notice' })
        return
      }
      sendJson(res, 200, { state: record.state })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (denyUnshared(req, res, true)) return
    let parsed
    try {
      const body = await readBody(req)
      parsed = JSON.parse(body.length === 0 ? '{}' : body)
    } catch {
      sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
      return
    }
    const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : ''
    const toolName = typeof parsed?.toolName === 'string' ? parsed.toolName.trim() : ''
    if (sessionId === '' || toolName === '') {
      sendJson(res, 400, { ok: false, error: 'sessionId and toolName are required' })
      return
    }
    try {
      const id = await createNotice({
        sessionId,
        toolName,
        callId: typeof parsed?.callId === 'string' ? parsed.callId : undefined,
        reason: typeof parsed?.reason === 'string' ? parsed.reason : '',
        currentSessionId: typeof parsed?.currentSessionId === 'string' ? parsed.currentSessionId : '',
      })
      sendJson(res, 200, { id })
    } catch (error) {
      ctx.logger?.warn?.(`approval-intercept: could not raise a notice: ${messageOf(error)}`)
      sendJson(res, 500, { ok: false, error: 'could not raise a notice' })
    }
  })

  route(DISMISS_PATH, async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (denyUnshared(req, res, true)) return
    let parsed
    try {
      const body = await readBody(req)
      parsed = JSON.parse(body.length === 0 ? '{}' : body)
    } catch {
      sendJson(res, 400, { ok: false, error: 'request body is not valid JSON' })
      return
    }
    const id = typeof parsed?.id === 'string' ? parsed.id : ''
    const record = notices.get(id)
    if (record === undefined) {
      sendJson(res, 404, { error: 'unknown notice' })
      return
    }
    if (byKey.get(record.key) === id) byKey.delete(record.key)
    if (record.state === 'pending') record.state = 'dismissed'
    try {
      ctx.notice.dismiss(id)
    } catch {
      // A notice already resolved by one of its buttons needs no dismissal.
    }
    sendJson(res, 200, { ok: true })
  })
}
