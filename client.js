/**
 * `@local/approval-intercept` — Client half.
 *
 * The official approval card must be displayed first. This half watches the
 * Session UI's pending interactions: when a live approval card belongs to a
 * Session other than the one the main Conversation is showing, it asks the Host
 * for a companion notice and then relays the notice's answer to that same
 * pending card (`PendingApproval.answer`). The card is never replaced, so the
 * user can always answer it directly instead.
 *
 * The third notice action ("Ask here") is handled by the Host: it sends the
 * request's short description into the Session the user is viewing. This half
 * only contributes that page's current Session as a fallback target.
 *
 * It also publishes which Session the main Conversation shows, so the Host can
 * pick the Session that receives the question.
 */

window.__ModuleLoader__.load({
  id: '@local/approval-intercept',
  factory(require) {
    /** Host endpoints registered by the package's `index.js`. */
    const TOKEN_PATH = '/approval-intercept/token'
    const PRESENCE_PATH = '/approval-intercept/presence'
    const NOTICE_PATH = '/approval-intercept/notice'
    /** The notice plugin's full-state event stream (EventSource, SSE). */
    const NOTICE_EVENTS_PATH = '/dsh-notice/events'
    /** Cordis associate key of the status table from DSH 0.4.0-alpha.1 on. */
    const STATUS_ASSOCIATE = 'uiSession:sessionStatus'
    /** Older associate key (DSH 0.3.x); still compatible at runtime in 0.4. */
    const STATUS_ASSOCIATE_LEGACY = 'uiSession.sessionStatus'
    const DISMISS_PATH = '/approval-intercept/dismiss'

    /** Presence heartbeat: well inside the Host's 30 s validity window. */
    const HEARTBEAT_MS = 10_000
    /** Let the official card render before the companion notice appears. */
    const NOTICE_DELAY_MS = 900
    /** Fallback notice-state poll cadence, used only without EventSource. */
    const POLL_MS = 700
    /** Give up the fallback poll after roughly one notice lifetime plus slack. */
    const MAX_POLLS = 240

    /**
     * Mint one per-page identity.
     *
     * @returns {string} a stable id for this page.
     */
    function makePageId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
      } catch {
        // Fall through to the timestamp form.
      }
      return `page-${String(Date.now())}-${Math.random().toString(36).slice(2)}`
    }

    /**
     * Read whether this page is visible rather than a hidden tab.
     *
     * @returns {boolean} the visibility answer.
     */
    function isVisible() {
      try {
        return document.visibilityState !== 'hidden'
      } catch {
        return true
      }
    }

    return {
      inject: ['sessions', 'uiSession'],
      apply(ctx) {
        // Diagnostic surface: readable from the page console, no behaviour.
        if (typeof window !== 'undefined') {
          window.__APPROVAL_INTERCEPT__ = { version: '1.1.9', applied: true, status: false, error: '', noticeEvents: 'idle', statusSource: '' }
        }
        const pageId = makePageId()
        let token = ''
        let lastPresenceKey = null
        let stopped = false
        /** pending approval key → one notice job. */
        const jobs = new Map()
        /**
         * Pending approval keys whose companion notice already ended without a
         * decision (timeout, dismiss, ask, or poll exhaustion). The approval is
         * still pending in its Session, but the notice must not come back on
         * the next scan; the key is released once the pending interaction ends.
         */
        const suppressed = new Set()
        /** EventSource carrying the notice plugin's full state frames. */
        let noticeStream = null
        /** True when this page has no usable EventSource and must poll. */
        let noticeFallback = typeof window.EventSource !== 'function'
        if (typeof window !== 'undefined' && window.__APPROVAL_INTERCEPT__) {
          window.__APPROVAL_INTERCEPT__.noticeEvents = noticeFallback ? 'fallback' : 'idle'
        }

        /**
         * Read the Host's per-process token once.
         *
         * @returns {Promise<string>} the token.
         */
        async function tokenValue() {
          if (token !== '') return token
          const response = await fetch(TOKEN_PATH, { cache: 'no-store', credentials: 'include' })
          if (!response.ok) throw new Error(`token request failed (${String(response.status)})`)
          const payload = await response.json()
          if (typeof payload?.token !== 'string' || payload.token === '') throw new Error('malformed token response')
          token = payload.token
          return token
        }

        /**
         * Read the Session the main Conversation is showing.
         *
         * A subagent tab in the right sidebar retains with its own source, so
         * `mainView` identifies the main column only.
         *
         * @returns {string} the Session id, or an empty string for no Session.
         */
        function mainSessionId() {
          try {
            const byId = ctx.sessions.list.getSnapshot().byId
            for (const row of Object.values(byId)) {
              if ((row?.retainedBy?.mainView ?? 0) > 0) return typeof row.id === 'string' ? row.id : ''
            }
          } catch {
            // A not-yet-ready list has no current Session.
          }
          return ''
        }

        /**
         * Publish this page's current Session to the Host.
         *
         * @param {boolean} force - send even when the answer did not change.
         */
        async function reportPresence(force) {
          if (stopped) return
          const sessionId = mainSessionId()
          const visible = isVisible()
          const key = `${visible ? 'v' : 'h'}:${sessionId}`
          if (!force && key === lastPresenceKey) return
          try {
            const value = await tokenValue()
            const response = await fetch(PRESENCE_PATH, {
              method: 'POST',
              cache: 'no-store',
              credentials: 'include',
              headers: {
                'content-type': 'application/json',
                'x-dsh-approval-intercept': value,
              },
              body: JSON.stringify({ pageId, sessionId, visible }),
            })
            if (response.ok) lastPresenceKey = key
          } catch {
            // The Host may not be reachable yet; the heartbeat retries.
          }
        }

        /**
         * POST one small JSON payload with the page token.
         *
         * @param {string} path - Host route.
         * @param {object} payload - JSON body.
         * @returns {Promise<object>} the decoded response.
         */
        async function postJson(path, payload) {
          const value = await tokenValue()
          const response = await fetch(path, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'include',
            headers: {
              'content-type': 'application/json',
              'x-dsh-approval-intercept': value,
            },
            body: JSON.stringify(payload),
          })
          if (!response.ok) throw new Error(`request failed (${String(response.status)})`)
          return response.json().catch(() => ({}))
        }

        /**
         * Read one notice's outcome.
         *
         * @param {string} id - notice id.
         * @returns {Promise<string>} the state, or an empty string on failure.
         */
        async function readNoticeState(id) {
          try {
            const response = await fetch(`${NOTICE_PATH}?id=${encodeURIComponent(id)}`, {
              cache: 'no-store',
              credentials: 'include',
            })
            if (!response.ok) return ''
            const payload = await response.json()
            return typeof payload?.state === 'string' ? payload.state : ''
          } catch {
            return ''
          }
        }

        /**
         * Stop one job, optionally withdrawing its notice.
         *
         * @param {object} job - the job record.
         * @param {boolean} dismiss - whether the notice should be withdrawn.
         * @param {boolean} [suppress] - whether the key must not raise another
         *   notice while its approval stays pending.
         */
        function finish(job, dismiss, suppress = false) {
          if (job.stopped === true) return
          job.stopped = true
          jobs.delete(job.key)
          if (suppress) suppressed.add(job.key)
          if (job.timer !== 0) {
            window.clearTimeout(job.timer)
            job.timer = 0
          }
          if (job.pollTimer !== 0) {
            window.clearTimeout(job.pollTimer)
            job.pollTimer = 0
          }
          if (job.settleTimer !== 0) {
            window.clearTimeout(job.settleTimer)
            job.settleTimer = 0
          }
          if (dismiss && job.noticeId !== '') {
            void postJson(DISMISS_PATH, { id: job.noticeId }).catch(() => {})
          }
          closeNoticeStreamIfIdle()
        }

        /**
         * Relay one settled notice decision to the displayed card.
         *
         * @param {object} job - the job record.
         * @param {'allowed-once' | 'rejected'} outcome - the decision.
         */
        async function answerCard(job, outcome) {
          if (job.pending.answerable === false) return
          try {
            await job.pending.answer(outcome)
          } catch {
            // The user answered the card directly, or it was withdrawn.
          }
        }

        /**
         * How many jobs still hold a live companion notice.
         *
         * @returns {number} notice count.
         */
        function waitingNotices() {
          let count = 0
          for (const job of jobs.values()) {
            if (job.stopped !== true && job.noticeId !== '') count += 1
          }
          return count
        }

        /**
         * Open the notice plugin's event stream while a notice is pending.
         *
         * The stream sends the complete notice list on connect and after every
         * change, so no periodic state read is needed. A notice leaving the list
         * means it settled; one on-demand read learns which action won.
         */
        function openNoticeStream() {
          if (noticeFallback || noticeStream !== null || typeof window.EventSource !== 'function') return
          let stream
          try {
            stream = new window.EventSource(NOTICE_EVENTS_PATH, { withCredentials: true })
          } catch {
            noticeFallback = true
            return
          }
          noticeStream = stream
          if (typeof window !== 'undefined' && window.__APPROVAL_INTERCEPT__) window.__APPROVAL_INTERCEPT__.noticeEvents = 'open'
          stream.onmessage = (event) => {
            let payload
            try {
              payload = JSON.parse(event.data)
            } catch {
              return
            }
            if (!Array.isArray(payload?.notices)) return
            const present = new Set()
            for (const entry of payload.notices) {
              if (typeof entry?.id === 'string') present.add(entry.id)
            }
            for (const job of [...jobs.values()]) {
              if (job.stopped === true || job.noticeId === '') continue
              if (!present.has(job.noticeId)) void settleNotice(job)
            }
          }
          stream.onerror = () => {
            // EventSource reconnects by itself and replays the full state on
            // open. Only a permanently failed stream falls back to polling.
            if (stream.readyState !== 2) return
            if (noticeStream === stream) noticeStream = null
            noticeFallback = true
            try {
              stream.close()
            } catch {
              // Already closed.
            }
            if (typeof window !== 'undefined' && window.__APPROVAL_INTERCEPT__) window.__APPROVAL_INTERCEPT__.noticeEvents = 'fallback'
            for (const job of [...jobs.values()]) {
              if (job.stopped !== true && job.noticeId !== '' && job.pollTimer === 0) {
                job.pollTimer = window.setTimeout(() => { void poll(job) }, POLL_MS)
              }
            }
          }
        }

        /** Close the event stream once no job holds a notice. */
        function closeNoticeStreamIfIdle() {
          if (noticeStream === null || waitingNotices() > 0) return
          try {
            noticeStream.close()
          } catch {
            // Already closed.
          }
          noticeStream = null
          if (typeof window !== 'undefined' && window.__APPROVAL_INTERCEPT__) window.__APPROVAL_INTERCEPT__.noticeEvents = 'idle'
        }

        /**
         * Relend one settled notice decision to the displayed card.
         *
         * @param {object} job - the job record.
         * @param {string} state - the Host's settled notice state.
         */
        async function applyState(job, state) {
          if (state === 'allow') {
            await answerCard(job, 'allowed-once')
            finish(job, false)
          } else if (state === 'deny') {
            await answerCard(job, 'rejected')
            finish(job, false)
          } else {
            // 'ask', 'timeout', 'dismissed', and 'cancelled' leave the card as
            // the only surface. Do not let a later scan raise this notice again.
            finish(job, false, true)
          }
        }

        /**
         * React to the notice leaving the notice plugin's list: read the Host's
         * settled state once and relay it. A short retry absorbs the broadcast
         * vs. settle ordering race.
         *
         * @param {object} job - the job record.
         */
        async function settleNotice(job) {
          if (job.stopped === true || job.settling === true) return
          job.settling = true
          const state = await readNoticeState(job.noticeId)
          if (job.stopped === true) return
          if (state === 'pending' || state === '') {
            job.settling = false
            job.settleRetry += 1
            if (job.settleRetry > 5) {
              finish(job, false, true)
              return
            }
            job.settleTimer = window.setTimeout(() => {
              job.settleTimer = 0
              void settleNotice(job)
            }, 150)
            return
          }
          job.settling = false
          await applyState(job, state)
        }

        /**
         * Fallback: read one notice until it settles, only without EventSource.
         *
         * @param {object} job - the job record.
         */
        async function poll(job) {
          if (job.stopped === true) return
          job.polls += 1
          if (job.polls > MAX_POLLS) {
            finish(job, true, true)
            return
          }
          const state = await readNoticeState(job.noticeId)
          if (job.stopped === true) return
          if (state === 'pending' || state === '') {
            job.pollTimer = window.setTimeout(() => { void poll(job) }, POLL_MS)
            return
          }
          await applyState(job, state)
        }

        /**
         * Ask the Host for the companion notice of one displayed card.
         *
         * @param {object} job - the job record.
         */
        async function raise(job) {
          if (job.stopped === true) return
          job.timer = 0
          // The card may have been answered, or the user may have switched to
          // its Session while the timer was pending.
          if (job.pending.answerable === false) {
            finish(job, false)
            return
          }
          if (job.sessionId === mainSessionId()) {
            finish(job, false)
            return
          }
          const pending = job.pending
          const payload = {
            sessionId: job.sessionId,
            toolName: pending.toolName,
            currentSessionId: mainSessionId(),
            ...(pending.callId === undefined ? {} : { callId: pending.callId }),
            ...(typeof pending.reason === 'string' ? { reason: pending.reason } : {}),
          }
          try {
            const result = await postJson(NOTICE_PATH, payload)
            if (job.stopped === true) return
            if (typeof result?.id !== 'string' || result.id === '') {
              finish(job, false)
              return
            }
            job.noticeId = result.id
            openNoticeStream()
            if (noticeFallback) {
              job.pollTimer = window.setTimeout(() => { void poll(job) }, POLL_MS)
            }
          } catch {
            // No notice is not an error: the card is still the primary surface.
            finish(job, false)
          }
        }

        /**
         * Whether a value is the status table (snapshot + subscription).
         *
         * @param {object} value - candidate service.
         * @returns {boolean} true when usable.
         */
        function usableStatus(value) {
          return value !== undefined && value !== null
            && typeof value.getSnapshot === 'function' && typeof value.subscribe === 'function'
        }

        /**
         * Resolve the status table across generations: 0.2.x exposes it as a
         * property of `uiSession`; 0.3.x provides the associate service
         * `uiSession.sessionStatus`; 0.4.0-alpha.1+ renames that associate key
         * to `uiSession:sessionStatus` (property access is unchanged).
         */
        function statusOf() {
          try {
            const fromProperty = ctx.uiSession?.sessionStatus
            if (usableStatus(fromProperty)) {
              statusOrigin = 'property'
              return fromProperty
            }
            if (typeof ctx.get === 'function') {
              const current = ctx.get(STATUS_ASSOCIATE)
              if (usableStatus(current)) {
                statusOrigin = `service:${STATUS_ASSOCIATE}`
                return current
              }
              const legacy = ctx.get(STATUS_ASSOCIATE_LEGACY)
              if (usableStatus(legacy)) {
                statusOrigin = `service:${STATUS_ASSOCIATE_LEGACY}`
                return legacy
              }
            }
          } catch {
            return undefined
          }
          return undefined
        }

        let statusRef = undefined
        let statusOrigin = ''

        /**
         * Reconcile the pending approval cards against live jobs.
         */
        function scan() {
          if (stopped) return
          const status = statusRef ?? statusOf()
          if (status === undefined) return
          let snapshot
          try {
            snapshot = status.getSnapshot()
          } catch {
            return
          }
          const main = mainSessionId()
          const live = new Set()
          for (const [sessionId, status] of snapshot) {
            const pending = status?.pendingInteraction
            if (pending === undefined || pending === null) continue
            if (pending.kind !== 'approval') continue
            if (pending.answerable === false) continue
            const key = pending.key
            live.add(key)
            // A notice that already timed out or was dismissed stays gone
            // until its approval settles, so a later scan cannot raise it again.
            if (suppressed.has(key)) continue
            if (sessionId === main) continue
            if (jobs.has(key)) continue
            const job = {
              key,
              pending,
              sessionId,
              noticeId: '',
              timer: 0,
              pollTimer: 0,
              polls: 0,
              settleTimer: 0,
              settleRetry: 0,
              settling: false,
              stopped: false,
            }
            jobs.set(key, job)
            job.timer = window.setTimeout(() => { void raise(job) }, NOTICE_DELAY_MS)
          }
          for (const job of [...jobs.values()]) {
            if (job.sessionId === main) {
              finish(job, job.noticeId !== '')
              continue
            }
            if (!live.has(job.key)) finish(job, job.noticeId !== '')
          }
          // Release the suppression once the approval is answered or withdrawn.
          for (const key of suppressed) {
            if (!live.has(key)) suppressed.delete(key)
          }
        }

        ctx.effect(() => {
          let stoppedHere = false
          let disposeStatus = () => {}
          let disposeInject = () => {}
          const attachStatus = (status, origin) => {
            if (stoppedHere || statusRef !== undefined || !usableStatus(status)) return
            statusRef = status
            disposeStatus = status.subscribe(() => { scan() })
            if (typeof window !== 'undefined' && window.__APPROVAL_INTERCEPT__) {
              window.__APPROVAL_INTERCEPT__.status = true
              window.__APPROVAL_INTERCEPT__.statusSource = origin
            }
            scan()
          }
          const disposeSessions = ctx.sessions.list.subscribe(() => {
            void reportPresence(false)
            scan()
          })
          attachStatus(statusOf(), statusOrigin)
          // 0.3.x provides the status table as `uiSession.sessionStatus`;
          // 0.4.0-alpha.1 renames the associate key to `uiSession:sessionStatus`.
          // Wait for both through the sanctioned inject path; 0.2.x already
          // attached through the property above and these fibers simply never run.
          if (statusRef === undefined && typeof ctx.inject === 'function') {
            const disposers = []
            for (const key of [STATUS_ASSOCIATE, STATUS_ASSOCIATE_LEGACY]) {
              try {
                disposers.push(ctx.inject([key], (scope) => {
                  if (stoppedHere) return
                  let injected
                  try {
                    injected = scope[key]
                      ?? (typeof scope.get === 'function' ? scope.get(key) : undefined)
                  } catch {
                    return
                  }
                  attachStatus(injected, `inject:${key}`)
                }) ?? (() => {}))
              } catch {
                // A deployment without this associate key keeps the other path.
              }
            }
            disposeInject = () => {
              for (const dispose of disposers) {
                try {
                  dispose?.()
                } catch {
                  // A disposed fiber needs no further cleanup.
                }
              }
            }
          }
          void reportPresence(true)
          scan()
          const heartbeat = window.setInterval(() => { void reportPresence(true) }, HEARTBEAT_MS)
          const onVisibility = () => { void reportPresence(true) }
          document.addEventListener('visibilitychange', onVisibility)
          return () => {
            stopped = true
            stoppedHere = true
            statusRef = undefined
            window.clearInterval(heartbeat)
            document.removeEventListener('visibilitychange', onVisibility)
            disposeStatus()
            disposeInject()
            disposeSessions?.()
            for (const job of [...jobs.values()]) finish(job, job.noticeId !== '')
            if (noticeStream !== null) {
              try {
                noticeStream.close()
              } catch {
                // Already closed.
              }
              noticeStream = null
            }
          }
        }, 'approval-intercept: Session presence and notice companion')
      },
    }
  },
})
