/**
 * Admission for the two Client endpoints.
 *
 * A resource list can name the sockets, workers, and child processes a Host
 * plugin is holding, so reading it is a local privilege, not a public page:
 * the read route asks the Web carrier's own admission question, and the write
 * route additionally needs the token minted for the current plugin activation.
 *
 * DSH 0.3.0 replaced `connection.requestRejection(request)` (which returned the
 * rejection status itself) with `connection.admit(request)` (which returns
 * `{ peer }` or `{ rejection }`). Both methods exist in 0.2.x, `admit` being what
 * `requestRejection` wrapped, so admission prefers `admit` and keeps the old
 * method as a capability-probed fallback. A Connection service that exposes
 * neither method fails closed: falling back to the Origin check there would let
 * a local `curl` read the list without the browser credential.
 *
 * @module @qeggs-dev/dsh-backend-resource/lib/admission
 */

/** Rejection statuses the Host may return for a refused request. */
const REJECTION_STATUSES = new Set([401, 403, 503])

/**
 * Normalize an admission answer to a status, or undefined when admitted.
 * @param {unknown} value - a status number, or anything else.
 * @returns {401 | 403 | 503 | undefined} the rejection status.
 */
function rejectionOf(value) {
  return REJECTION_STATUSES.has(value) ? value : undefined
}

/**
 * Whether a write may proceed on its `Origin` header alone.
 *
 * The real boundary is the activation token plus {@link requestAdmission}; this
 * check only refuses an explicitly foreign `http(s)` origin, which is what a
 * page loaded from another site would send. The desktop application serves its
 * page from its own scheme, so its fetches arrive with an opaque `null` origin
 * (or no origin at all); treating those as foreign would reject the real GUI.
 * @param {string | undefined} origin - the request's `Origin` header.
 * @param {string | undefined} host - the request's `Host` header.
 * @returns {boolean} whether the request may proceed.
 */
export function writeOriginAllowed(origin, host) {
  if (origin === undefined || origin === '' || origin === 'null') return true
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return true
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
  return typeof host === 'string' && host !== '' && parsed.host === host
}

/**
 * Ask the Web carrier whether this request carries the browser credential DSH
 * issued to its own page.
 *
 * A bare `curl` on loopback cannot read the resource list this way. A
 * deployment that composes no Connection service, or a test fixture without one,
 * gets `undefined` here and relies on the Origin check plus the write token. A
 * Connection service that exposes neither admission method rejects with 403
 * instead of silently falling back to the Origin check, which a local request
 * without an `Origin` header would pass.
 * @param {object | undefined} ctx - context that may expose `connection`.
 * @param {Record<string, string | string[] | undefined>} headers - request headers.
 * @returns {401 | 403 | 503 | undefined} a rejection status, or undefined when admitted.
 */
export function requestAdmission(ctx, headers) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  if (connection === undefined || connection === null) return undefined
  const request = { headers }
  try {
    // 0.3.0 and later: admit() answers with the Peer or a rejection.
    if (typeof connection.admit === 'function') {
      const admission = connection.admit(request)
      if (typeof admission === 'number') return rejectionOf(admission)
      return rejectionOf(admission?.rejection)
    }
    // 0.2.x: requestRejection() answers with the status itself.
    if (typeof connection.requestRejection === 'function') {
      return rejectionOf(connection.requestRejection(request))
    }
    // Neither method: fail closed rather than trusting the Origin header alone.
    return 403
  } catch {
    // A throwing admission check fails closed.
    return 403
  }
}
