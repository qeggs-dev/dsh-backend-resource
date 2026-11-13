/**
 * `@local/backend-resource` — Client half.
 *
 * One compact control beside the session-title actions, shaped like the shipped
 * background-task list: a count chip that appears only while the registry holds
 * a resource, opening a closable panel with one row per resource. Each row can
 * close its resource (or retry a close that threw); the panel dismisses on
 * outside click, Escape, scroll, or its own close button.
 *
 * The Host owns the only truth. The panel polls `GET /backend-resource/state`
 * (same-origin, no token needed for the read) and posts `POST
 * /backend-resource/cancel` with the token that read returned. Nothing about a
 * held value crosses the wire except its type name, so a socket or a worker
 * never has to be serializable.
 *
 * The panel is portalled to the document body because the session header is
 * clipped and faded; a fixed panel rendered in place would be cut to a sliver.
 */

window.__ModuleLoader__.load({
  id: '@local/backend-resource',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Portal seeded by the platform; a missing seed degrades to in-place. */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      createPortal = null
    }

    /** Dictionary namespace owned by this plugin. */
    const NS = 'backend-resource'

    /** Host endpoints registered by this package's `index.js`. */
    const STATE_PATH = '/backend-resource/state'
    const CANCEL_PATH = '/backend-resource/cancel'
    /** Header carrying the token minted for the current Host activation. */
    const TOKEN_HEADER = 'x-dsh-backend-resource'

    /** How often the registry is re-read while the control is mounted. */
    const POLL_MS = 2_000
    /** No Host read may hang the control: past this it fails quietly. */
    const REQUEST_TIMEOUT_MS = 15_000
    /** Panel width, shared by the anchor math and the panel. */
    const MENU_WIDTH = 340
    /** Tallest the panel may grow before its list scrolls. */
    const MENU_MAX_HEIGHT = 400

    const zh = {
      'trigger.one': '1 个资源',
      'trigger.other': '{count} 个资源',
      'panel.title': '后台资源',
      'panel.aria': '后台资源列表',
      'panel.hint': '其他插件用 ctx.backendResources.register() 注册资源',
      'panel.close': '关闭资源列表',
      'panel.empty': '没有正在管理的后台资源',
      'status.active': '运行中',
      'status.cancelling': '正在关闭',
      'status.failed': '关闭失败',
      'action.close': '关闭',
      'action.closing': '关闭中',
      'action.retry': '重试',
      'action.remove': '移除',
      'row.failed': '关闭时出错：{reason}',
      'row.unknownError': '未知错误',
      'row.noDetail': '无附加信息',
      'duration.seconds': '{seconds} 秒',
      'duration.minutes': '{minutes} 分 {seconds} 秒',
      'duration.hours': '{hours} 小时 {minutes} 分',
      'failure.read': '读取资源列表失败',
      'failure.close': '关闭资源失败',
    }

    const en = {
      'trigger.one': '1 resource',
      'trigger.other': '{count} resources',
      'panel.title': 'Background resources',
      'panel.aria': 'Background resource list',
      'panel.hint': 'Other plugins register resources with ctx.backendResources.register()',
      'panel.close': 'Close resource list',
      'panel.empty': 'No managed background resources',
      'status.active': 'active',
      'status.cancelling': 'closing',
      'status.failed': 'close failed',
      'action.close': 'Close',
      'action.closing': 'Closing',
      'action.retry': 'Retry',
      'action.remove': 'Remove',
      'row.failed': 'Close failed: {reason}',
      'row.unknownError': 'unknown error',
      'row.noDetail': 'no detail',
      'duration.seconds': '{seconds}s',
      'duration.minutes': '{minutes}m {seconds}s',
      'duration.hours': '{hours}h {minutes}m',
      'failure.read': 'Could not read the resource list',
      'failure.close': 'Could not close the resource',
    }

    const CSS = [
      // Trigger matches the shipped background-task chip beside it: tertiary
      // label, no surface of its own, hover lifts only the text colour.
      '.br-root{display:inline-flex;align-items:center;flex:none}',
      '.br-chip{display:inline-flex;align-items:center;gap:3px;min-height:28px;padding:3px 2px;border:0;border-radius:var(--dsw-radius-sm, 6px);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;transition:color .12s ease}',
      '.br-chip:hover{color:var(--dsw-alias-label-secondary)}',
      '.br-chip:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.br-chip[aria-expanded="true"]{color:var(--dsw-alias-label-secondary)}',
      '.br-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}',
      '.br-dot[data-state="busy"]{background:var(--dsw-alias-state-warn-primary)}',
      '.br-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary)}',
      '.br-chevron{flex:none;display:block;opacity:.7;transition:transform .12s ease}',
      '.br-chevron[data-open="true"]{transform:rotate(180deg)}',
      // The panel is the same material as shipped menus (background-task list,
      // roster menus): the translucent `--dsw-specific-menu` fill, the blur
      // token that makes that fill read as frost, and the prominent elevation
      // whose stroke colour follows the theme. A flat alias surface (for
      // example `--dsw-alias-bg-overlay`) stays mid-grey in both themes and is
      // why the first version looked wrong in light and dark alike.
      '.br-panel{position:fixed;z-index:1100;box-sizing:border-box;display:flex;flex-direction:column;padding:4px;border:0;border-radius:12px;background:var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));backdrop-filter:var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter, blur(40px) saturate(150%));--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent, 0 0 0 .5px rgba(127,127,127,.25), 0 12px 32px rgba(0,0,0,.18));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}',
      '.br-head{display:flex;align-items:center;gap:6px;padding:4px 2px 4px 6px}',
      '.br-title{font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.br-count{margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.br-x{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit}',
      '.br-x:hover{background:var(--dsw-alias-fill-l1, rgba(127,127,127,.1));color:var(--dsw-alias-label-primary)}',
      '.br-x:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.br-list{list-style:none;margin:0;padding:0;overflow-y:auto;overscroll-behavior:contain}',
      '.br-row{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border-radius:8px;color:var(--dsw-alias-label-primary)}',
      '.br-row:hover{background:var(--dsw-alias-fill-l1, rgba(127,127,127,.1))}',
      '.br-body{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}',
      '.br-line{display:flex;align-items:center;gap:6px;min-width:0}',
      '.br-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px}',
      '.br-kind{flex:none;padding:0 6px;border-radius:5px;background:var(--dsw-alias-fill-l2, rgba(127,127,127,.14));font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);text-transform:lowercase}',
      '.br-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.br-error{font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary);word-break:break-word}',
      '.br-actions{flex:none;display:flex;align-items:center;gap:4px;padding-top:1px}',
      '.br-action{padding:1px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}',
      '.br-action:hover:not(:disabled){background:var(--dsw-alias-fill-l1, rgba(127,127,127,.1));color:var(--dsw-alias-label-primary)}',
      '.br-action:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.br-action:disabled{opacity:.55;cursor:default}',
      '.br-note{padding:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.br-note[data-tone="error"]{color:var(--dsw-alias-state-error-primary);opacity:1}',
    ].join('\n')

    /** A request signal that fails instead of hanging. */
    function requestSignal() {
      try {
        return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined
      } catch {
        return undefined
      }
    }

    /** Readable message for any thrown value. */
    function messageOf(value) {
      return value instanceof Error ? value.message : String(value)
    }

    /**
     * Read this Session's visible resources plus globally owned ones.
     * @param sessionId - owning Session id.
     * @returns the state payload.
     */
    async function readState(sessionId) {
      const query = new URLSearchParams({ session: sessionId }).toString()
      const response = await fetch(`${STATE_PATH}?${query}`, { cache: 'no-store', signal: requestSignal() })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload !== null && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`)
      }
      return payload ?? {}
    }

    /**
     * Ask the Host to close or release one resource. A failed close is a normal
     * payload (the row reports it), so only transport errors reject.
     * @param token - token minted for this Host activation.
     * @param body - `{ id }`, `{ id, release: true }`, or `{ all: true }`.
     * @returns the Host acknowledgement.
     */
    async function requestCancel(token, body) {
      const response = await fetch(CANCEL_PATH, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
        body: JSON.stringify(body),
        signal: requestSignal(),
      })
      const payload = await response.json().catch(() => null)
      if (payload !== null && typeof payload === 'object') return payload
      return { ok: false, error: `HTTP ${response.status}` }
    }

    /** A resource that can still be closed, or is being closed. */
    function isLive(row) {
      return row.status === 'active' || row.status === 'cancelling'
    }

    /** Marker colour: live, closing, or failed. */
    function dotState(status) {
      if (status === 'failed') return 'error'
      if (status === 'cancelling') return 'busy'
      return 'live'
    }

    /**
     * Live rows first in start order, then failed rows newest-first. Two rows
     * that failed in the same millisecond fall back to start order, so the sort
     * never depends on map iteration order.
     */
    function ordered(resources) {
      return [...resources].sort((left, right) => {
        const liveLeft = isLive(left)
        if (liveLeft !== isLive(right)) return liveLeft ? -1 : 1
        if (liveLeft) return left.startedAt - right.startedAt
        const finishedLeft = left.finishedAt ?? left.updatedAt ?? left.startedAt
        const finishedRight = right.finishedAt ?? right.updatedAt ?? right.startedAt
        return finishedRight - finishedLeft || left.startedAt - right.startedAt
      })
    }

    /** Elapsed time in at most two adjacent units. */
    function formatDuration(elapsedMs, t) {
      const total = Math.max(0, Math.floor(elapsedMs / 1_000))
      const seconds = total % 60
      const minutes = Math.floor(total / 60) % 60
      const hours = Math.floor(total / 3_600)
      if (hours > 0) return t('duration.hours', { hours, minutes })
      if (minutes > 0) return t('duration.minutes', { minutes, seconds })
      return t('duration.seconds', { seconds })
    }

    /** Human status word for a row. */
    function statusLabel(status, t) {
      if (status === 'cancelling') return t('status.cancelling')
      if (status === 'failed') return t('status.failed')
      return t('status.active')
    }

    /**
     * The session-title control: a count chip that opens the closable panel.
     * It renders nothing while the registry holds no resource, so an ordinary
     * conversation never grows a control for a capability it is not using.
     * @param props - runtime slot props (sessionId) plus the namespace translator.
     * @returns the chip and its panel, or null when there is nothing to show.
     */
    function ResourceListAction(props) {
      const t = props.t
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''

      const [state, setState] = React.useState({ status: 'idle', resources: [], token: '', error: null })
      const [open, setOpen] = React.useState(false)
      const [box, setBox] = React.useState(null)
      const [now, setNow] = React.useState(() => Date.now())
      const [busyId, setBusyId] = React.useState('')
      const [failure, setFailure] = React.useState(null)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const chipRef = React.useRef(null)

      const refresh = React.useCallback(() => {
        if (sessionId.length === 0) return Promise.resolve()
        return readState(sessionId).then(
          (payload) => {
            setState({
              status: 'ready',
              token: typeof payload.token === 'string' ? payload.token : '',
              resources: Array.isArray(payload.resources) ? payload.resources : [],
              error: null,
            })
          },
          (error) => {
            // A read that fails means the registry cannot be observed: drop the
            // stale rows rather than leaving a chip that closes nothing. The
            // component renders nothing until a later poll succeeds again.
            setState({
              status: 'error',
              token: '',
              resources: [],
              error: messageOf(error),
            })
          },
        )
      }, [sessionId])

      // The registry also changes when another plugin registers or drops a
      // resource, so the control polls rather than subscribing to one producer.
      React.useEffect(() => {
        if (sessionId.length === 0) return undefined
        const tick = () => {
          if (document.visibilityState === 'hidden') return
          void refresh()
        }
        tick()
        const timer = setInterval(tick, POLL_MS)
        return () => clearInterval(timer)
      }, [sessionId, refresh])

      // Dismiss on outside click or Escape. Scrolling and resizing do NOT
      // dismiss: the conversation scrolls on every streamed token and every
      // new tool row, so closing on scroll made the panel vanish the moment a
      // turn started. The panel is re-anchored instead (effect below).
      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && rootRef.current.contains(event.target)) return
          if (panelRef.current !== null && panelRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      /**
       * Anchor box for the panel under (or above) the chip.
       * @returns {{left: number, top: number, maxHeight: number} | null} the box,
       *   or null when the chip is not mounted.
       */
      const place = React.useCallback(() => {
        const rect = chipRef.current === null ? null : chipRef.current.getBoundingClientRect()
        if (rect === null) return null
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8))
        const below = window.innerHeight - rect.bottom - 12
        const above = rect.top - 12
        const maxHeight = Math.max(80, Math.min(MENU_MAX_HEIGHT, Math.max(below, above)))
        return below >= above
          ? { left, top: rect.bottom + 6, maxHeight }
          : { left, top: Math.max(8, rect.top - 6 - maxHeight), maxHeight }
      }, [])

      // Keep the fixed-position panel glued to the chip while the page scrolls
      // or the window resizes (a streamed answer scrolls the conversation
      // constantly). Only the anchor leaving the viewport closes it.
      React.useEffect(() => {
        if (!open) return undefined
        let frame = 0
        const sync = () => {
          frame = 0
          const rect = chipRef.current === null ? null : chipRef.current.getBoundingClientRect()
          if (rect === null) return
          if (rect.bottom < 0 || rect.top > window.innerHeight) {
            setOpen(false)
            return
          }
          const next = place()
          if (next === null) return
          setBox((previous) => (
            previous !== null
              && previous.left === next.left
              && previous.top === next.top
              && previous.maxHeight === next.maxHeight
              ? previous
              : next
          ))
        }
        const schedule = () => {
          if (frame === 0) frame = requestAnimationFrame(sync)
        }
        const onScroll = (event) => {
          // Scrolling the panel's own list must not re-anchor anything.
          if (event.target instanceof Node && panelRef.current !== null && panelRef.current.contains(event.target)) return
          schedule()
        }
        document.addEventListener('scroll', onScroll, true)
        window.addEventListener('resize', schedule)
        return () => {
          document.removeEventListener('scroll', onScroll, true)
          window.removeEventListener('resize', schedule)
          if (frame !== 0) cancelAnimationFrame(frame)
        }
      }, [open, place])

      const rows = React.useMemo(() => ordered(state.resources), [state.resources])
      const liveCount = rows.filter(isLive).length

      // The clock only runs while an open panel shows something that moves.
      React.useEffect(() => {
        if (!open || liveCount === 0) return undefined
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1_000)
        return () => clearInterval(timer)
      }, [open, liveCount])

      // The last resource going away removes the control; close first so a
      // resource registered later does not pop the panel open unprompted.
      React.useEffect(() => {
        if (open && state.status === 'ready' && rows.length === 0) setOpen(false)
      }, [open, state.status, rows.length])

      if (state.status !== 'ready' || rows.length === 0) return null

      const countLabel = rows.length === 1 ? t('trigger.one') : t('trigger.other', { count: rows.length })

      const toggle = () => {
        if (open) {
          setOpen(false)
          return
        }
        setBox(place() ?? { left: 8, top: 8, maxHeight: MENU_MAX_HEIGHT })
        setFailure(null)
        setNow(Date.now())
        setOpen(true)
        void refresh()
      }

      const run = (body) => {
        if (busyId.length > 0 || state.token.length === 0) return
        const id = typeof body.id === 'string' ? body.id : ''
        setBusyId(id)
        setFailure(null)
        requestCancel(state.token, body)
          .then((payload) => {
            if (payload.ok !== true) setFailure(typeof payload.error === 'string' ? payload.error : t('failure.close'))
            return refresh()
          })
          .catch((error) => setFailure(messageOf(error)))
          .finally(() => setBusyId(''))
      }

      const chip = h(
        'button',
        {
          type: 'button',
          ref: chipRef,
          className: 'br-chip',
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': countLabel,
          title: countLabel,
          onClick: toggle,
        },
        liveCount > 0 ? h('span', { className: 'br-dot', 'data-state': 'live', 'aria-hidden': 'true' }) : null,
        h('span', null, countLabel),
        h(
          'svg',
          {
            className: 'br-chevron',
            'data-open': open ? 'true' : 'false',
            width: 12,
            height: 12,
            viewBox: '0 0 12 12',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.6,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('path', { d: 'M3 4.8 6 7.8l3-3' }),
        ),
      )

      const rowNode = (row) => {
        const live = isLive(row)
        const elapsed = live ? now - row.startedAt : (row.finishedAt ?? row.updatedAt ?? row.startedAt) - row.startedAt
        const metaParts = []
        if (typeof row.detail === 'string' && row.detail.length > 0) metaParts.push(row.detail)
        else if (typeof row.valueType === 'string' && row.valueType.length > 0) metaParts.push(row.valueType)
        else metaParts.push(t('row.noDetail'))
        metaParts.push(statusLabel(row.status, t))
        if (row.status !== 'failed') metaParts.push(formatDuration(elapsed, t))

        const busy = busyId === row.id
        const actions = row.status === 'failed'
          ? [
            h('button', {
              key: 'retry',
              type: 'button',
              className: 'br-action',
              disabled: busy || live,
              onClick: () => run({ id: row.id }),
            }, busy ? t('action.closing') : t('action.retry')),
            h('button', {
              key: 'remove',
              type: 'button',
              className: 'br-action',
              disabled: busy,
              onClick: () => run({ id: row.id, release: true }),
            }, t('action.remove')),
          ]
          : [
            h('button', {
              key: 'close',
              type: 'button',
              className: 'br-action',
              disabled: busy || row.status === 'cancelling',
              onClick: () => run({ id: row.id }),
            }, row.status === 'cancelling' ? t('action.closing') : busy ? t('action.closing') : t('action.close')),
          ]

        return h(
          'li',
          { key: row.id, className: 'br-row' },
          h('span', { className: 'br-dot', 'data-state': dotState(row.status), 'aria-hidden': 'true' }),
          h(
            'div',
            { className: 'br-body' },
            h(
              'div',
              { className: 'br-line' },
              h('span', { className: 'br-kind' }, row.kind),
              h('span', { className: 'br-label', title: row.label }, row.label),
            ),
            row.status === 'failed'
              ? h('div', { className: 'br-error' }, t('row.failed', { reason: row.error ?? t('row.unknownError') }))
              : h('div', { className: 'br-meta', title: metaParts.join(' · ') }, metaParts.join(' · ')),
          ),
          h('div', { className: 'br-actions' }, actions),
        )
      }

      const panel = open
        ? h(
          'div',
          {
            className: 'br-panel',
            role: 'dialog',
            'aria-label': t('panel.aria'),
            // Shipped menus tag their surface so the dark theme can pick the
            // hairline stroke colour that matches the menu material.
            'data-menu-material': '',
            ref: panelRef,
            style: {
              left: box === null ? 8 : box.left,
              top: box === null ? 8 : box.top,
              width: MENU_WIDTH,
              maxHeight: box === null ? MENU_MAX_HEIGHT : box.maxHeight,
            },
          },
          h(
            'div',
            { className: 'br-head' },
            h('span', { className: 'br-title' }, t('panel.title')),
            h('span', { className: 'br-count' }, countLabel),
            h(
              'button',
              {
                type: 'button',
                className: 'br-x',
                'aria-label': t('panel.close'),
                title: t('panel.close'),
                onClick: () => setOpen(false),
              },
              h(
                'svg',
                {
                  width: 12,
                  height: 12,
                  viewBox: '0 0 12 12',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.6,
                  strokeLinecap: 'round',
                  'aria-hidden': 'true',
                },
                h('path', { d: 'M3 3l6 6M9 3l-6 6' }),
              ),
            ),
          ),
          failure === null ? null : h('div', { className: 'br-note', 'data-tone': 'error' }, failure),
          rows.length === 0
            ? h('div', { className: 'br-note' }, t('panel.empty'))
            : h('ul', { className: 'br-list', 'aria-label': t('panel.aria') }, rows.map(rowNode)),
          h('div', { className: 'br-note' }, t('panel.hint')),
        )
        : null

      const portalled = panel !== null && createPortal !== null ? createPortal(panel, document.body) : panel

      return h(
        React.Fragment,
        null,
        h('style', { key: 'br-style' }, CSS),
        h('span', { ref: rootRef, className: 'br-root' }, chip),
        portalled,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'backend-resource: locale')
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'backend-resource',
          // After the shipped job list: process work reads before held resources.
          order: 30,
          locale: NS,
        }, ResourceListAction))
      },
    }
  },
})
