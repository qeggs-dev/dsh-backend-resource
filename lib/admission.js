/**
 * Admission for the two Client endpoints.
 *
 * A resource list can name the sockets, workers, and child processes a Host
 * plugin is holding, so reading it is a local privilege, not a public page:
 * the read route asks the Web carrier's own question through
 * `ctx.connection.requestRejection`, and the write route additionally needs the
 * token minted for the current plugin activation.
 *
 * @module @qeggs-dev/dsh-backend-resource/lib/admission
 */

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
 * gets `undefined` here and relies on the Origin check plus the write token.
 * @param {object | undefined} ctx - context that may expose `connection`.
 * @param {Record<string, string | string[] | undefined>} headers - request headers.
 * @returns {401 | 403 | undefined} a rejection status, or undefined when admitted.
 */
export function requestAdmission(ctx, headers) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  if (connection === undefined || connection === null || typeof connection.requestRejection !== 'function') {
    return undefined
  }
  try {
    const rejection = connection.requestRejection({ headers })
    return rejection === 401 || rejection === 403 ? rejection : undefined
  } catch {
    // A throwing admission check fails closed.
    return 403
  }
}
