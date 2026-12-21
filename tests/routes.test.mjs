/**
 * Route admission and cancellation, driven through the real handlers with a
 * fake Web carrier: no socket, no Host, no browser.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CANCEL_PATH, EVENTS_PATH, STATE_PATH, TOKEN_HEADER, installRoutes } from '../lib/routes.js'
import { createResourceRegistry } from '../registry.js'

/**
 * Build the fake carrier, a registry, and the installed handlers.
 * @param {{ connection?: object, waitMs?: number }} [options] - fake Connection service and wait bound.
 * @returns {object} the test bed.
 */
function harness(options = {}) {
  const handlers = new Map()
  const routes = []
  const cleanups = []
  const scoped = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:1234',
      register: (route) => {
        routes.push(route)
        handlers.set(route.path, route.handler)
        return () => handlers.delete(route.path)
      },
    },
    effect: (effect) => {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    get: (name) => (name === 'connection' ? options.connection : undefined),
  }
  const registry = createResourceRegistry()
  const { token } = installRoutes(scoped, registry, options.waitMs === undefined ? {} : { waitMs: options.waitMs })
  return { registry, token, handlers, routes, cleanups }
}

/**
 * Build a request the handlers accept.
 * @param {{ method?: string, url?: string, headers?: object, body?: string }} [init] - request fields.
 * @returns {object} the fake request.
 */
function makeRequest(init = {}) {
  const chunks = init.body === undefined ? [] : [Buffer.from(init.body)]
  const listeners = new Map()
  const request = {
    method: init.method ?? 'GET',
    url: init.url ?? STATE_PATH,
    headers: init.headers ?? {},
    // Node emits IncomingMessage 'close' as soon as resume() completes an empty
    // GET body; mirror that so a waiter must not depend on req 'close'.
    resume() {
      setImmediate(() => request.emit('close'))
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  return request
}

/**
 * Build a response that resolves once the handler ends it.
 * @returns {object} the fake response, with `done` and `json()`.
 */
function makeResponse() {
  let markEnded
  const listeners = new Map()
  const response = {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      response.status = status
      response.headers = headers ?? {}
      response.headersSent = true
    },
    end(data) {
      if (data !== undefined) response.body = String(data)
      response.writableEnded = true
      markEnded()
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    },
    json() {
      return JSON.parse(response.body)
    },
  }
  response.ended = new Promise((resolve) => {
    markEnded = resolve
  })
  return response
}

/**
 * Run one handler and wait for its response.
 * @param {object} bed - harness result.
 * @param {string} path - route path.
 * @param {object} init - request init.
 * @returns {Promise<object>} the finished response.
 */
async function call(bed, path, init, peer) {
  const handler = bed.handlers.get(path)
  assert.ok(handler, `no handler for ${path}`)
  const response = makeResponse()
  handler(makeRequest(init), response, peer)
  await response.ended
  return response
}

test('routes declare required auth and skip Connection when the carrier admitted', async () => {
  const bed = harness({
    connection: {
      admit: () => {
        throw new Error('must not be asked twice')
      },
    },
  })
  assert.equal(bed.routes.length, 3)
  for (const route of bed.routes) assert.equal(route.auth, 'required')

  const response = await call(bed, STATE_PATH, {}, { id: 'peer-1' })
  assert.equal(response.status, 200)
  assert.equal(response.json().ok, true)
})

test('the state route answers when no Connection service is composed', async () => {
  const bed = harness()
  bed.registry.register({ label: 'socket', value: {} })

  const response = await call(bed, STATE_PATH, { url: `${STATE_PATH}?session=s1` })
  assert.equal(response.status, 200)
  const payload = response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.resources.length, 1)
  assert.equal(payload.resources[0].label, 'socket')
  assert.equal(typeof payload.token, 'string')
})

test('the state route refuses a request the Web carrier does not admit', async () => {
  const bed = harness({ connection: { requestRejection: () => 401 } })
  const response = await call(bed, STATE_PATH, {})
  assert.equal(response.status, 401)
  assert.equal(response.json().ok, false)
})

test('0.3.x admit(): a rejection status reaches the response', async () => {
  const bed = harness({ connection: { admit: () => ({ rejection: 403 }) } })
  const response = await call(bed, STATE_PATH, {})
  assert.equal(response.status, 403)
  assert.equal(response.json().ok, false)
})

test('0.3.x admit(): an admitted Peer lets the state route answer', async () => {
  const bed = harness({ connection: { admit: () => ({ peer: { id: 'peer-1' } }) } })
  const response = await call(bed, STATE_PATH, {})
  assert.equal(response.status, 200)
  assert.equal(response.json().ok, true)
})

test('a Connection service without admission methods fails the read route closed', async () => {
  const bed = harness({ connection: { createPeer: () => ({}) } })
  const response = await call(bed, STATE_PATH, {})
  assert.equal(response.status, 403)
  assert.equal(response.json().ok, false)
})

test('a throwing admission check fails closed', async () => {
  const bed = harness({
    connection: {
      requestRejection: () => {
        throw new Error('carrier exploded')
      },
    },
  })
  const response = await call(bed, STATE_PATH, {})
  assert.equal(response.status, 403)
})

test('an admitted request still cannot come from a foreign http(s) origin', async () => {
  const bed = harness()
  const response = await call(bed, STATE_PATH, { headers: { origin: 'http://evil.example' } })
  assert.equal(response.status, 403)
  assert.match(response.json().error, /cross-origin/u)
})

test('opaque, missing, and desktop-scheme origins are admitted', async () => {
  for (const origin of [undefined, 'null', 'dsh-app://app']) {
    const bed = harness()
    const response = await call(bed, STATE_PATH, { headers: origin === undefined ? {} : { origin } })
    assert.equal(response.status, 200, `origin ${String(origin)} should be admitted`)
  }
})

test('the state route rejects a non-GET method', async () => {
  const bed = harness()
  const response = await call(bed, STATE_PATH, { method: 'POST' })
  assert.equal(response.status, 405)
})

test('cancel requires the activation token and an own origin', async () => {
  const bed = harness()
  const missing = await call(bed, CANCEL_PATH, { method: 'POST', body: '{"id":"x"}' })
  assert.equal(missing.status, 403)

  const foreign = await call(bed, CANCEL_PATH, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: bed.token, origin: 'http://evil.example' },
    body: '{"id":"x"}',
  })
  assert.equal(foreign.status, 403)
})

test('cancel closes a registered resource and reports it gone afterwards', async () => {
  const bed = harness()
  const closed = []
  const handle = bed.registry.register({
    label: 'worker',
    value: {},
    cancel: (reason) => closed.push(reason),
  })

  const response = await call(bed, CANCEL_PATH, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: bed.token },
    body: JSON.stringify({ id: handle.id, reason: 'from the panel' }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(response.json(), { ok: true, status: 'cancelled' })
  assert.deepEqual(closed, ['from the panel'])
  assert.equal(bed.registry.size, 0)

  const again = await call(bed, CANCEL_PATH, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: bed.token },
    body: JSON.stringify({ id: handle.id }),
  })
  assert.equal(again.status, 404)
  assert.equal(again.json().code, 'unknown-resource')
})

test('cancel all with an empty registry is a no-op, not an error', async () => {
  const bed = harness()
  const response = await call(bed, CANCEL_PATH, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: bed.token },
    body: '{"all":true}',
  })
  assert.equal(response.status, 200)
  assert.deepEqual(response.json(), { ok: true, cancelled: 0 })
})

test('cancel rejects a body without an id', async () => {
  const bed = harness()
  const response = await call(bed, CANCEL_PATH, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: bed.token },
    body: '{}',
  })
  assert.equal(response.status, 400)
})

test('release stops tracking without running the cancel callback', async () => {
  const bed = harness()
  let cancelled = 0
  const handle = bed.registry.register({
    label: 'detached',
    value: {},
    cancel: () => {
      cancelled += 1
    },
  })

  const response = await call(bed, CANCEL_PATH, {
    method: 'POST',
    headers: { [TOKEN_HEADER]: bed.token },
    body: JSON.stringify({ id: handle.id, release: true }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(response.json(), { ok: true, released: true })
  assert.equal(cancelled, 0)
})

/** Let queued promise continuations run. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Start one long-poll request without waiting for its response.
 * @param {object} bed - harness result.
 * @param {string} url - request URL.
 * @returns {{ request: object, response: object }} the live exchange.
 */
function openEvents(bed, url) {
  const request = makeRequest({ url })
  const response = makeResponse()
  bed.handlers.get(EVENTS_PATH)(request, response)
  return { request, response }
}

test('events: an absent or stale rev returns the full snapshot at once', async () => {
  const bed = harness()
  const handle = bed.registry.register({ label: 'socket', value: {} })

  const first = await call(bed, EVENTS_PATH, { url: `${EVENTS_PATH}?session=s1` })
  assert.equal(first.status, 200)
  assert.equal(first.json().resources.length, 1)
  assert.equal(first.json().revision, bed.registry.revision)

  bed.registry.register({ label: 'timer', value: {} })
  const stale = await call(bed, EVENTS_PATH, { url: `${EVENTS_PATH}?session=s1&rev=0` })
  assert.equal(stale.status, 200)
  assert.equal(stale.json().resources.length, 2)

  bed.registry.cancel(handle.id).catch(() => {})
})

test('events: a current rev is held until this Session\'s visible set changes', async () => {
  const bed = harness({ waitMs: 5_000 })
  const { request, response } = openEvents(bed, `${EVENTS_PATH}?session=s1&rev=${bed.registry.revision}`)
  await settle()
  assert.equal(response.writableEnded, false)

  bed.registry.register({ label: 'mine', value: {}, sessionId: 's1' })
  await response.ended
  assert.equal(response.status, 200)
  const payload = response.json()
  assert.equal(payload.resources.length, 1)
  assert.equal(payload.resources[0].label, 'mine')
  assert.equal(payload.revision, bed.registry.revision)
  request.emit('close')
})

test('events: a change invisible to this Session leaves the waiter parked', async () => {
  const bed = harness({ waitMs: 5_000 })
  const { response } = openEvents(bed, `${EVENTS_PATH}?session=s1&rev=${bed.registry.revision}`)
  await settle()

  bed.registry.register({ label: 'other', value: {}, sessionId: 's2' })
  await settle()
  assert.equal(response.writableEnded, false)

  bed.registry.register({ label: 'mine', value: {}, sessionId: 's1' })
  await response.ended
  assert.equal(response.json().resources.length, 1)
})

test('events: the heartbeat bound returns the current snapshot', async () => {
  const bed = harness({ waitMs: 15 })
  const response = await call(bed, EVENTS_PATH, { url: `${EVENTS_PATH}?session=s1&rev=${bed.registry.revision}` })
  assert.equal(response.status, 200)
  assert.equal(response.json().ok, true)
  assert.equal(response.json().resources.length, 0)
})

test('events: a disconnected waiter is released and never written to later', async () => {
  const bed = harness({ waitMs: 5_000 })
  const { response } = openEvents(bed, `${EVENTS_PATH}?session=s1&rev=${bed.registry.revision}`)
  await settle()

  // The response close is the disconnect: release the waiter and its timer.
  response.emit('close')
  bed.registry.register({ label: 'mine', value: {}, sessionId: 's1' })
  await settle()
  assert.equal(response.writableEnded, false)
})

test('events: a completed request body close is not treated as a disconnect', async () => {
  const bed = harness({ waitMs: 5_000 })
  const { request, response } = openEvents(bed, `${EVENTS_PATH}?session=s1&rev=${bed.registry.revision}`)
  await settle()
  // Node's IncomingMessage 'close' fires once the GET body completes; the
  // parked request must still wake on a real resource change.
  request.emit('close')
  await settle()
  bed.registry.register({ label: 'mine', value: {}, sessionId: 's1' })
  await response.ended
  assert.equal(response.status, 200)
  assert.equal(response.json().resources.length, 1)
})

test('events: admission and origin checks match the state route', async () => {
  const denied = harness({ connection: { requestRejection: () => 401 } })
  const rejected = await call(denied, EVENTS_PATH, { url: EVENTS_PATH })
  assert.equal(rejected.status, 401)

  const foreign = harness()
  const crossOrigin = await call(foreign, EVENTS_PATH, { url: EVENTS_PATH, headers: { origin: 'http://evil.example' } })
  assert.equal(crossOrigin.status, 403)

  const carrier = harness({ connection: { admit: () => ({ rejection: 403 }) } })
  const refused = await call(carrier, EVENTS_PATH, { url: EVENTS_PATH })
  assert.equal(refused.status, 403)
})

test('events: plugin teardown ends held waiters instead of leaking them', async () => {
  const bed = harness({ waitMs: 5_000 })
  const { response } = openEvents(bed, `${EVENTS_PATH}?session=s1&rev=${bed.registry.revision}`)
  await settle()
  for (const cleanup of bed.cleanups) cleanup()
  await response.ended
  assert.equal(response.status, 503)
})
