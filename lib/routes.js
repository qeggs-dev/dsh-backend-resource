/**
 * The HTTP endpoints the Client control talks to.
 *
 * They live beside `index.js` so the admission and cancellation paths can be
 * driven directly by tests with a fake Web carrier, without a Host, Cordis, or
 * a real socket.
 *
 * @module @qeggs-dev/dsh-backend-resource/lib/routes
 */

import { randomUUID } from 'node:crypto'
import { requestAdmission, writeOriginAllowed } from './admission.js'

/** Read-only state read by the Client control; requires browser admission. */
export const STATE_PATH = '/backend-resource/state'
/**
 * Long-poll feed: answers at once when the caller is behind, otherwise holds
 * the request until the visible resource set changes (or the heartbeat bound).
 */
export const EVENTS_PATH = '/backend-resource/events'
/** Cancellation and release; requires the activation token and an own origin. */
export const CANCEL_PATH = '/backend-resource/cancel'
/** Header carrying the token minted for this plugin activation. */
export const TOKEN_HEADER = 'x-dsh-backend-resource'
/** Reason recorded when the Client does not supply one. */
export const DEFAULT_REASON = 'closed from the resource list'

/** Upper bound on a cancel request body. */
const MAX_BODY_BYTES = 8_192
/**
 * How long one held long-poll request may stay open without a visible change.
 * On expiry the current snapshot is returned so the Client reissues its wait
 * and a dead connection is noticed; there is no fixed client poll interval.
 */
export const HEARTBEAT_MS = 25_000

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - server response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable body.
 */
export function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

/**
 * Read a small JSON object body.
 * @param {import('node:http').IncomingMessage} req - incoming request.
 * @returns {Promise<Record<string, unknown>>} the parsed body.
 */
export async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  const parsed = JSON.parse(text)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object')
  }
  return parsed
}

/**
 * Register the endpoints once a web server is available.
 *
 * The plugin itself never requires one: a headless composition still gets
 * `ctx.backendResources`, it just has no page to drive.
 *
 * Both routes declare `auth: 'required'`: on DSH 0.3.x the carrier performs the
 * browser admission itself (`webserver/authorize`) and passes the admitted Peer
 * as the handler's third argument, so the handler must not ask Connection again
 * — `connection.admit()` reaches `connection.authentication`, which a plugin
 * context has not injected, and would throw (and fail the GUI closed). On 0.2.x
 * there is no Peer, and the handler falls back to asking Connection directly.
 * @param {object} scoped - context carrying `webServer` and `effect`.
 * @param {object} registry - the shared resource registry.
 * @param {object} scoped.webServer - Web carrier service.
 * @param {(effect: () => unknown, label: string) => unknown} scoped.effect - effect registrar.
 * @param {{ waitMs?: number }} [options] - long-poll bound override for tests.
 * @returns {{ token: string }} the token minted for this installation.
 */
export function installRoutes(scoped, registry, options = {}) {
  const webServer = scoped.webServer
  const origin = webServer.getOrigin()
  const token = randomUUID()
  const waitMs = typeof options.waitMs === 'number' && options.waitMs >= 0 ? options.waitMs : HEARTBEAT_MS

  /** @type {Set<object>} long-poll requests waiting for a visible change. */
  const waiters = new Set()

  /**
   * The resource views one caller may see.
   * @param {string | undefined} sessionId - owning Session, or undefined for all.
   * @returns {object[]} fresh views.
   */
  function resourcesFor(sessionId) {
    return registry.list(sessionId === undefined ? undefined : { sessionId })
  }

  /**
   * The complete state snapshot the Client reconciles from.
   * @param {string | undefined} sessionId - owning Session, or undefined for all.
   * @returns {string} JSON text.
   */
  function snapshotText(sessionId) {
    return JSON.stringify({
      ok: true,
      token,
      revision: registry.revision,
      resources: resourcesFor(sessionId),
    })
  }

  /**
   * Write one JSON body already serialized.
   * @param {import('node:http').ServerResponse} res - server response.
   * @param {number} status - HTTP status.
   * @param {string} text - JSON text.
   */
  function sendJsonText(res, status, text) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  /**
   * Admit one read request: the carrier's Peer on 0.3.x, Connection on 0.2.x,
   * plus the own-origin fence.
   * @param {import('node:http').IncomingMessage} req - incoming request.
   * @param {import('node:http').ServerResponse} res - server response.
   * @param {object} [peer] - the Peer the carrier already admitted (0.3.x).
   * @returns {boolean} whether the request may proceed.
   */
  function admitted(req, res, peer) {
    if (peer === undefined) {
      const rejection = requestAdmission(scoped, req.headers)
      if (rejection !== undefined) {
        sendJson(res, rejection, { ok: false, error: 'forbidden' })
        return false
      }
    }
    if (!writeOriginAllowed(req.headers.origin, req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
      return false
    }
    return true
  }

  /**
   * Parse the query of this plugin's route.
   * @param {import('node:http').IncomingMessage} req - incoming request.
   * @returns {URLSearchParams} the query parameters.
   */
  function queryOf(req) {
    try {
      return new URL(req.url ?? STATE_PATH, origin).searchParams
    } catch {
      // A malformed query reads as "every resource"; the Client always sends one.
      return new URLSearchParams()
    }
  }

  /**
   * Replace the session id in the request query.
   * @param {URLSearchParams} query - request query.
   * @returns {string | undefined} the Session id.
   */
  function sessionOf(query) {
    const value = query.get('session')
    return value !== null && value.length > 0 ? value : undefined
  }

  /**
   * Send one waiter its snapshot and stop tracking it.
   * @param {object} waiter - waiting request record.
   * @param {string} text - JSON text.
   */
  function finish(waiter, text) {
    if (waiter.done || waiter.res.writableEnded) return
    waiter.done = true
    waiters.delete(waiter)
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    try {
      sendJsonText(waiter.res, 200, text)
    } catch {
      // The peer went away between the check and the write.
    }
  }

  /**
   * Wake every waiter whose visible resource set differs from what it has.
   * Changes to another Session's resources leave this waiter parked.
   */
  function wake() {
    if (waiters.size === 0) return
    for (const waiter of [...waiters]) {
      const resources = resourcesFor(waiter.sessionId)
      const key = JSON.stringify(resources)
      if (key === waiter.key) continue
      finish(waiter, JSON.stringify({
        ok: true,
        token,
        revision: registry.revision,
        resources,
      }))
    }
  }

  // The Client never polls: the Host pushes a snapshot on every visible change.
  scoped.effect(() => {
    const stop = registry.onChange(() => wake())
    return () => {
      stop()
      for (const waiter of [...waiters]) {
        waiter.done = true
        waiters.delete(waiter)
        if (waiter.timer !== undefined) clearTimeout(waiter.timer)
        try {
          if (!waiter.res.writableEnded) {
            sendJsonText(waiter.res, 503, JSON.stringify({ ok: false, error: 'unavailable' }))
          }
        } catch {
          // Already gone.
        }
      }
    }
  }, 'backend-resource: resource change feed')

  /**
   * @param {string} path - exact path.
   * @param {import('node:http').RequestListener} handler - route handler.
   */
  const route = (path, handler) => scoped.effect(
    () => webServer.register({ kind: 'exact', path, handler, auth: 'required' }),
    `backend-resource: ${path}`,
  )

  /**
   * Read this Session's resources plus globally owned ones.
   * @param {import('node:http').IncomingMessage} req - incoming request.
   * @param {import('node:http').ServerResponse} res - server response.
   * @param {object} [peer] - the Peer the carrier already admitted (0.3.x).
   */
  function state(req, res, peer) {
    req.resume()
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!admitted(req, res, peer)) return
    sendJsonText(res, 200, snapshotText(sessionOf(queryOf(req))))
  }

  /**
   * Long-poll the visible resource set.
   *
   * The Client sends `rev` = the revision of its last snapshot. When it is
   * absent or behind, the current snapshot is returned at once. When it is
   * current the request is held until this Session's visible resources change
   * (the Host wakes it through `registry.onChange`), or until `waitMs` expires
   * and a heartbeat snapshot is returned. No fixed poll interval exists on the
   * Client; a response is simply followed by the next wait.
   * @param {import('node:http').IncomingMessage} req - incoming request.
   * @param {import('node:http').ServerResponse} res - server response.
   * @param {object} [peer] - the Peer the carrier already admitted (0.3.x).
   */
  function events(req, res, peer) {
    if (req.method !== 'GET') {
      req.resume()
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!admitted(req, res, peer)) return
    const query = queryOf(req)
    const sessionId = sessionOf(query)
    const revParam = query.get('rev')
    const seen = revParam !== null && revParam.length > 0 ? Number(revParam) : Number.NaN
    if (!Number.isFinite(seen) || seen !== registry.revision) {
      sendJsonText(res, 200, snapshotText(sessionId))
      return
    }

    const waiter = {
      res,
      sessionId,
      key: JSON.stringify(resourcesFor(sessionId)),
      timer: undefined,
      done: false,
    }
    waiters.add(waiter)
    waiter.timer = setTimeout(() => {
      waiter.timer = undefined
      finish(waiter, snapshotText(sessionId))
    }, waitMs)
    if (typeof waiter.timer?.unref === 'function') waiter.timer.unref()

    // A client that disconnects releases its seat and its timer at once.
    // Only the response 'close' marks a disconnect here: with `req.resume()`
    // Node emits IncomingMessage 'close' as soon as the empty GET body completes,
    // which would drop a parked waiter immediately (verified against Node 24).
    const release = () => {
      if (waiter.done) return
      waiter.done = true
      waiters.delete(waiter)
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    }
    res.on?.('close', release)
  }

  /**
   * Close or release one resource, or close them all.
   * @param {import('node:http').IncomingMessage} req - incoming request.
   * @param {import('node:http').ServerResponse} res - server response.
   */
  function cancel(req, res) {
    if (req.method !== 'POST') {
      req.resume()
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!writeOriginAllowed(req.headers.origin, req.headers.host) || req.headers[TOKEN_HEADER] !== token) {
      req.resume()
      sendJson(res, 403, { ok: false, error: 'request rejected' })
      return
    }
    readBody(req).then(
      (body) => {
        // One async body, so a failure inside it still answers instead of
        // becoming an unhandled rejection with the socket left open.
        const handle = async () => {
          const reason = typeof body.reason === 'string' ? body.reason : DEFAULT_REASON
          if (body.all === true) {
            const cancelled = await registry.cancelAll(reason)
            sendJson(res, 200, { ok: true, cancelled })
            return
          }
          if (typeof body.id !== 'string' || body.id.length === 0) {
            sendJson(res, 400, { ok: false, error: 'expected `id` or `all`' })
            return
          }
          if (body.release === true) {
            const released = registry.release(body.id)
            sendJson(res, 200, { ok: true, released })
            return
          }
          try {
            const status = await registry.cancel(body.id, reason)
            sendJson(res, 200, { ok: true, status })
          } catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'cancel-failed'
            sendJson(res, code === 'unknown-resource' ? 404 : 409, {
              ok: false,
              status: 'failed',
              code,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        handle().catch((error) => {
          if (res.headersSent) {
            res.end()
            return
          }
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        })
      },
      (error) => {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      },
    )
  }

  route(STATE_PATH, state)
  route(EVENTS_PATH, events)
  route(CANCEL_PATH, cancel)
  return { token }
}
