/**
 * `@local/approval-intercept` — Client half.
 *
 * Headless: it renders nothing. Its whole job is to tell the Host which
 * Session the main Conversation is showing, so the Host can separate "the
 * user is looking at this Session" from "the approval card is rendered into a
 * column nobody is watching".
 *
 * The identity comes from the Session list row retained by `mainView` — the
 * same fact the shell uses for the selected row, the document title, and the
 * settings panel. A page with no selected Session reports an empty id, which
 * still counts as a live page: approvals then go to a notice, because no
 * conversation column is on screen to hold the card.
 *
 * It also performs the Host's open-the-Session hand-off: when an intercepted
 * approval is returned to the official card, the page showing it must be the
 * one the user is on, so the Host asks the pages to switch there.
 */

window.__ModuleLoader__.load({
  id: '@local/approval-intercept',
  factory(require) {
    /** Host endpoints registered by the package's `index.js`. */
    const TOKEN_PATH = '/approval-intercept/token'
    const PRESENCE_PATH = '/approval-intercept/presence'
    const STATE_PATH = '/approval-intercept/state'

    /** Presence heartbeat: well inside the Host's 30 s validity window. */
    const HEARTBEAT_MS = 10_000
    /** Open-hand-off poll cadence; mirrors the notice card's own 1.5 s poll. */
    const OPEN_POLL_MS = 2_000
    /** A hand-off older than this is stale and must not move the user's view. */
    const OPEN_FRESH_MS = 12_000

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
      inject: ['sessions'],
      apply(ctx) {
        const pageId = makePageId()
        let token = ''
        let lastKey = null
        let lastOpenSeq = 0
        let stopped = false

        /**
         * Read the Host's per-process presence token once.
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
        async function report(force) {
          if (stopped) return
          const sessionId = mainSessionId()
          const visible = isVisible()
          const key = `${visible ? 'v' : 'h'}:${sessionId}`
          if (!force && key === lastKey) return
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
            if (response.ok) lastKey = key
          } catch {
            // The Host may not be reachable yet; the heartbeat retries.
          }
        }

        /**
         * Switch the main Conversation to one Session.
         *
         * @param {string} sessionId - the target Session.
         */
        function navigate(sessionId) {
          if (typeof sessionId !== 'string' || sessionId === '') return
          try {
            ctx.get('uiWorkspace')?.openSession(sessionId)
          } catch {
            // Navigation is a convenience; the decision itself never depends on it.
          }
        }

        /**
         * Honour one fresh open-the-Session hand-off from the Host.
         */
        async function pollOpen() {
          if (stopped) return
          try {
            const response = await fetch(STATE_PATH, { cache: 'no-store', credentials: 'include' })
            if (!response.ok) return
            const payload = await response.json()
            const open = payload?.open
            if (open === null || typeof open !== 'object') return
            if (typeof open.seq !== 'number' || open.seq <= lastOpenSeq) return
            lastOpenSeq = open.seq
            if (typeof open.ts !== 'number' || Date.now() - open.ts > OPEN_FRESH_MS) return
            navigate(open.sessionId)
          } catch {
            // The next poll retries.
          }
        }

        ctx.effect(() => {
          const dispose = ctx.sessions.list.subscribe(() => { void report(false) })
          void report(true)
          const heartbeat = window.setInterval(() => { void report(true) }, HEARTBEAT_MS)
          const openTimer = window.setInterval(() => { void pollOpen() }, OPEN_POLL_MS)
          void pollOpen()
          const onVisibility = () => { void report(true) }
          document.addEventListener('visibilitychange', onVisibility)
          return () => {
            stopped = true
            window.clearInterval(heartbeat)
            window.clearInterval(openTimer)
            document.removeEventListener('visibilitychange', onVisibility)
            dispose?.()
          }
        }, 'approval-intercept: Session presence')
      },
    }
  },
})
