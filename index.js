/**
 * `@local/backend-resource` — managed background resources for the Host.
 *
 * Background jobs answer "what work is the model running?", and `ctx.jobs`
 * gives that work an id, a lifecycle, and a way to stop it. This plugin does
 * the same for everything else a plugin keeps alive across calls: sockets,
 * workers, watchers, child processes, or a plain object holding a timer. A
 * plugin hands over **any JavaScript value plus one cancel callback** and gets
 * back a handle; the registry owns identity, lifecycle state, change
 * notifications, and the guarantee that the callback runs at most once.
 *
 * Two surfaces share one registry:
 * - `ctx.backendResources` for other Host plugins (see the README example);
 * - the Client control registered by `client.js`, which polls
 *   `GET /backend-resource/state` and posts `POST /backend-resource/cancel`.
 *
 * Configuration (`config` in the row, optional):
 * - `unloadTimeoutMs` (default `3000`): how long unloading waits for cancel
 *   callbacks before releasing whatever is still held.
 *
 * The registry starts empty: nothing is registered by this package, and the
 * Client control stays hidden until a producer registers its first resource.
 *
 * @module @local/backend-resource
 */

import { randomUUID } from 'node:crypto'
import { createResourceRegistry, ResourceError, RESOURCE_STATUS } from './registry.js'

export { ResourceError, RESOURCE_STATUS } from './registry.js'

/** Read-only state read by the Client control; same-origin GET. */
const STATE_PATH = '/backend-resource/state'
/** Cancellation and release; requires the token minted for this activation. */
const CANCEL_PATH = '/backend-resource/cancel'
/** Header carrying the per-activation token. */
const TOKEN_HEADER = 'x-dsh-backend-resource'
/** Upper bound on a cancel request body. */
const MAX_BODY_BYTES = 8_192
/** Reason used when the Client does not supply one. */
const DEFAULT_REASON = 'closed from the resource list'
/** Reason used when the plugin unloads while resources are held. */
const UNLOAD_REASON = 'backend-resource plugin unloading'

/**
 * Build the `ctx.backendResources` surface over one registry.
 * @param {object} registry - the registry from `registry.js`.
 * @returns {object} the service value.
 */
function createService(registry) {
  return {
    register: registry.register,
    list: registry.list,
    get: registry.get,
    has: registry.has,
    entries: registry.entries,
    update: registry.update,
    touch: registry.touch,
    cancel: registry.cancel,
    release: registry.release,
    cancelAll: registry.cancelAll,
    onChange: registry.onChange,
    get size() {
      return registry.size
    },
    get revision() {
      return registry.revision
    },
    get disposed() {
      return registry.disposed
    },
  }
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - server response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable body.
 */
function sendJson(res, status, payload) {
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
async function readBody(req) {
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
 * Register the two HTTP endpoints once a web server is available. The plugin
 * itself never requires one: a headless composition still gets the service.
 * @param {import('cordis').Context} scoped - context carrying `webServer`.
 * @param {object} registry - the shared registry.
 */
function installRoutes(scoped, registry) {
  const webServer = scoped.webServer
  const origin = webServer.getOrigin()
  const token = randomUUID()

  /**
   * Whether a request may use these endpoints: same origin, or no Origin header
   * (the desktop shell's own fetches send `dsh-app://app`).
   * @param {import('node:http').IncomingMessage} req - incoming request.
   * @returns {boolean} whether the request is admissible.
   */
  function sameOrigin(req) {
    const requestOrigin = req.headers.origin
    return requestOrigin === undefined || requestOrigin === origin || requestOrigin === 'dsh-app://app'
  }

  /**
   * @param {string} path - exact path.
   * @param {import('node:http').RequestListener} handler - route handler.
   */
  const route = (path, handler) => scoped.effect(
    () => webServer.register({ kind: 'exact', path, handler }),
    `backend-resource: ${path}`,
  )

  route(STATE_PATH, (req, res) => {
    req.resume()
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!sameOrigin(req)) {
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
  })

  route(CANCEL_PATH, (req, res) => {
    if (req.method !== 'POST') {
      req.resume()
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!sameOrigin(req) || req.headers[TOKEN_HEADER] !== token) {
      req.resume()
      sendJson(res, 403, { ok: false, error: 'request rejected' })
      return
    }
    readBody(req).then(
      (body) => {
        // One async handler body, so a failure inside it still answers instead
        // of becoming an unhandled rejection with the socket left open.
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
            const failed = error instanceof ResourceError ? error : new ResourceError('cancel-failed', String(error))
            sendJson(res, failed.code === 'unknown-resource' ? 404 : 409, {
              ok: false,
              status: RESOURCE_STATUS.FAILED,
              code: failed.code,
              error: failed.message,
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
  })
}

/**
 * Mount the registry, the unload cleanup, and — when a web server is present —
 * the Client endpoints. Nothing is registered here: producers populate the
 * registry, and the Client control stays hidden until one does.
 * @param {import('cordis').Context} ctx - plugin context.
 * @param {{ unloadTimeoutMs?: number }} [config] - row config.
 */
export function apply(ctx, config = {}) {
  const registry = createResourceRegistry()
  const service = createService(registry)
  ctx.provide('backendResources', service)

  const unloadTimeoutMs = typeof config.unloadTimeoutMs === 'number' && config.unloadTimeoutMs >= 0
    ? config.unloadTimeoutMs
    : undefined

  ctx.effect(
    () => () => registry.dispose(UNLOAD_REASON, unloadTimeoutMs),
    'backend-resource: cancel held resources on unload',
  )

  ctx.inject(['webServer'], (scoped) => installRoutes(scoped, registry))
}
