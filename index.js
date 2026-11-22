/**
 * `@local/approval-intercept` — Host half.
 *
 * The approval seam (`ctx.approval`) offers each ask to the composed answerers.
 * In the desktop profile the terminal answerer is the Web UI's approval card,
 * which is rendered into the Session's own conversation column: when the user
 * is looking at another Session (or none), the card waits in a column nobody is
 * watching and the turn looks stuck.
 *
 * This plugin sits in front of that answerer with a `prepend` listener. When
 * the requesting Session is not the one the main Conversation currently shows,
 * it claims the request with a notice card (three buttons: allow once, reject,
 * or hand the decision back to the official card). A timeout, a dismissal, a
 * click that opens the card, or the explicit third button all delegate with
 * `next()`, so the ordinary card still owns the fallback path.
 *
 * "Which Session is the main Conversation showing" is reported by the Client
 * half: each page posts the Session whose list row is retained by `mainView`.
 * With no live page reporting, this half keeps the official card instead of
 * guessing, so a page that predates the plugin never loses its approval UI.
 *
 * @module @local/approval-intercept
 */

import { randomUUID } from 'node:crypto'

/** Cordis plugin name. */
export const name = 'approval-intercept'

/** Host services this package needs. */
export const inject = ['notice', 'webServer']

/** Same-origin token endpoint read by the Client before it may report presence. */
const TOKEN_PATH = '/approval-intercept/token'
/** Presence reports posted by the Client half. */
const PRESENCE_PATH = '/approval-intercept/presence'
/** Read-only hand-off telling pages to open a Session. */
const STATE_PATH = '/approval-intercept/state'

/** Upper bound on one request body; presence payloads are tiny. */
const MAX_BODY_BYTES = 16 * 1024
/** How long one page's presence report stays valid without a heartbeat. */
const PRESENCE_TTL_MS = 30_000
/** Notice lifetime before the decision goes back to the official card. */
const NOTICE_TIMEOUT_SECONDS = 120
/** How long a client may honour one open-the-Session hand-off. */
const OPEN_REQUEST_TTL_MS = 12_000
/** Longest request reason kept in the card body. */
const MAX_REASON_CHARS = 400
/** Longest Session title kept in the card title. */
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
 * Read the requesting Agent's Session identity.
 *
 * @param {object} request - the approval request.
 * @returns {string} the Session id, or an empty string.
 */
function sessionIdOf(request) {
  const id = request?.agent?.session?.id
  return typeof id === 'string' ? id : ''
}

/**
 * Tell whether the requesting Session is a delegated subagent.
 *
 * Subagent approvals are owned by the `subagent-access` plugin's own notice
 * flow; claiming them here would double-ask the user.
 *
 * @param {object} request - the approval request.
 * @returns {boolean} true for a subagent Session.
 */
function isSubagent(request) {
  return request?.agent?.session?.header?.origin === 'subagent'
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
 * Render the notice body for one intercepted request.
 *
 * @param {{ toolName: string, reason: string, label: string, sessionId: string }} spec - request facts.
 * @returns {string} the card body.
 */
export function noticeBody(spec) {
  const reason = spec.reason === '' ? '（未说明 / not stated）' : spec.reason
  return [
    '当前界面不在这个会话，所以把这次审批放到了这张卡片上。',
    'The main Conversation is not showing this Session, so the approval is offered here.',
    '',
    `工具 / Tool: ${spec.toolName}`,
    `原因 / Reason: ${reason}`,
    `会话 / Session: ${spec.label}`,
    `会话 ID / Session id: ${spec.sessionId}`,
    '',
    '用「允许一次」或「拒绝」在这里决定；点「默认卡片」把决定交回官方审批卡片。',
    'Choose allow once or reject here, or fall back to the official approval card.',
    `${NOTICE_TIMEOUT_SECONDS} 秒内没有选择，这张卡会关闭并交回官方审批卡片。`,
  ].join('\n')
}

/**
 * Apply the plugin: presence transport, then the answering listener.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context with the notice and web-server services.
 */
export function apply(ctx) {
  const token = randomUUID()
  const origin = ctx.webServer.getOrigin()

  /** pageId → { sessionId, visible, at }; a page that stopped reporting expires. */
  const presence = new Map()
  /** Last "open this Session" hand-off polled by the pages. */
  let openRequest = null
  let openSequence = 0

  /**
   * Accept only requests that come from this application page.
   *
   * @param {import('node:http').IncomingMessage} req - the request.
   * @returns {boolean} whether the Origin header is acceptable.
   */
  function originAllowed(req) {
    const requestOrigin = req.headers.origin
    return requestOrigin === undefined || requestOrigin === origin || requestOrigin === 'dsh-app://app'
  }

  /**
   * Drop presence records whose heartbeat stopped.
   */
  function prunePresence() {
    const now = Date.now()
    for (const [pageId, record] of presence) {
      if (now - record.at > PRESENCE_TTL_MS) presence.delete(pageId)
    }
  }

  /**
   * Answer whether the user is looking at one Session right now.
   *
   * With no live page reporting, the official card is kept: a page that
   * predates this plugin must not lose its approval UI.
   *
   * @param {string} sessionId - the requesting Session.
   * @returns {boolean} true when the official card should answer.
   */
  function isWatched(sessionId) {
    const now = Date.now()
    let livePages = 0
    for (const [pageId, record] of presence) {
      if (now - record.at > PRESENCE_TTL_MS) {
        presence.delete(pageId)
        continue
      }
      livePages += 1
      if (record.sessionId === sessionId && record.visible === true) return true
    }
    return livePages === 0
  }

  /**
   * Best-effort Session title for the card; falls back to the id.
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
   * Ask one page to switch to a Session on the next poll.
   *
   * @param {string} sessionId - the Session to open.
   */
  function requestOpen(sessionId) {
    openSequence += 1
    openRequest = { seq: openSequence, sessionId, ts: Date.now() }
  }

  /**
   * Wait for one notice to settle, withdrawing it when the request is aborted.
   *
   * @param {{ id: string, result: Promise<object> }} handle - the notice handle.
   * @param {AbortSignal | undefined} signal - the approval request's cancellation.
   * @returns {Promise<object>} the settled result.
   */
  function waitFor(handle, signal) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        try {
          signal?.removeEventListener('abort', onAbort)
        } catch {
          // A signal without listener support changes nothing.
        }
        resolve(value)
      }
      const onAbort = () => {
        try {
          ctx.notice.dismiss(handle.id)
        } catch {
          // A card already resolved by the user needs no dismissal.
        }
        finish({ action: 'cancelled', reason: 'aborted' })
      }
      handle.result.then(finish, () => finish({ action: 'cancelled' }))
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      try {
        signal?.addEventListener('abort', onAbort, { once: true })
      } catch {
        // Without listener support the request simply cannot be withdrawn.
      }
    })
  }

  /**
   * Ask the user through a notice card and translate the answer.
   *
   * @param {object} request - the approval request being claimed.
   * @param {string} sessionId - its Session identity.
   * @param {() => Promise<string>} next - the rest of the answerer chain.
   * @returns {Promise<string>} the closed approval outcome.
   */
  async function decide(request, sessionId, next) {
    const signal = request?.signal
    if (signal?.aborted === true) return 'cancelled'
    const label = await labelOf(sessionId)
    let handle
    try {
      handle = ctx.notice.create({
        title: '审批请求 · Approval requested',
        notice: noticeBody({
          toolName: clip(request?.toolName, 120) || 'unknown',
          reason: clip(request?.reason, MAX_REASON_CHARS),
          label,
          sessionId,
        }),
        color: 'WARN',
        timeout: NOTICE_TIMEOUT_SECONDS,
        // A display label only: no `sessionId`, because a notice bound to a
        // Session also injects a follow-up message into that Session on every
        // reaction, and deciding an approval must not queue a new turn.
        sessionTitle: label,
        actions: [
          { id: 'allow', label: '允许一次 · Allow once', variant: 'primary' },
          { id: 'deny', label: '拒绝 · Reject', variant: 'danger' },
          { id: 'card', label: '默认卡片 · Default card' },
        ],
      })
    } catch (error) {
      ctx.logger?.warn?.(`approval-intercept: could not raise an approval notice: ${messageOf(error)}`)
      return next()
    }

    const outcome = await waitFor(handle, signal)
    if (signal?.aborted === true) return 'cancelled'
    if (outcome.action === 'button') {
      if (outcome.buttonId === 'allow') return 'allowed-once'
      if (outcome.buttonId === 'deny') return 'rejected'
      // 'card' falls through: the official card takes the decision, and the
      // user asked for it, so that Session becomes the one on screen.
      requestOpen(sessionId)
      return next()
    }
    if (outcome.action === 'opened') {
      // A body click is the user asking to go to that Session.
      requestOpen(sessionId)
      return next()
    }
    // Timeout, dismissal, or eviction: hand the decision back without moving
    // the user's view; an ignored card is not a navigation request.
    return next()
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
    sendJson(res, 200, { token })
  })

  route(PRESENCE_PATH, async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (!originAllowed(req)) {
      res.writeHead(403).end()
      return
    }
    if (req.headers['x-dsh-approval-intercept'] !== token) {
      res.writeHead(403).end()
      return
    }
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
    prunePresence()
    sendJson(res, 200, { ok: true })
  })

  route(STATE_PATH, (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    const fresh = openRequest !== null && Date.now() - openRequest.ts <= OPEN_REQUEST_TTL_MS
    sendJson(res, 200, { open: fresh ? openRequest : null })
  })

  ctx.on('approval/request', async (request, next) => {
    let sessionId = ''
    try {
      sessionId = sessionIdOf(request)
    } catch {
      return next()
    }
    if (sessionId === '' || isSubagent(request) || isWatched(sessionId)) return next()
    try {
      return await decide(request, sessionId, next)
    } catch (error) {
      ctx.logger?.warn?.(`approval-intercept: ${messageOf(error)}; falling back to the official card`)
      return next()
    }
  }, { prepend: true })
}
