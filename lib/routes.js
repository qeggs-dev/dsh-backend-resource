/**
 * The two HTTP endpoints the Client control talks to.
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
/** Cancellation and release; requires the activation token and an own origin. */
export const CANCEL_PATH = '/backend-resource/cancel'
/** Header carrying the token minted for this plugin activation. */
export const TOKEN_HEADER = 'x-dsh-backend-resource'
/** Reason recorded when the Client does not supply one. */
export const DEFAULT_REASON = 'closed from the resource list'

/** Upper bound on a cancel request body. */
const MAX_BODY_BYTES = 8_192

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
 * Register the two endpoints once a web server is available.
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
 * @returns {{ token: string }} the token minted for this installation.
 */
export function installRoutes(scoped, registry) {
  const webServer = scoped.webServer
  const origin = webServer.getOrigin()
  const token = randomUUID()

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
    // 0.3.x hands the admitted Peer in; only 0.2.x has to ask Connection itself.
    if (peer === undefined) {
      const rejection = requestAdmission(scoped, req.headers)
      if (rejection !== undefined) {
        sendJson(res, rejection, { ok: false, error: 'forbidden' })
        return
      }
    }
    if (!writeOriginAllowed(req.headers.origin, req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
      return
    }
    let sessionId
    try {
      const url = new URL(req.url ?? STATE_PATH, origin)
      const value = url.searchParams.get('session')
      if (value !== null && value.length > 0) sessionId = value
    } catch {
      // A malformed query reads as "every resource"; the Client always sends one.
    }
    sendJson(res, 200, {
      ok: true,
      token,
      revision: registry.revision,
      resources: registry.list(sessionId === undefined ? undefined : { sessionId }),
    })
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
  route(CANCEL_PATH, cancel)
  return { token }
}
