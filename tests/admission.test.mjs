/**
 * Admission matrix: the Origin fence for writes, and the Connection hand-off
 * for reads across the 0.2.x and 0.3.x service shapes.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestAdmission, writeOriginAllowed } from '../lib/admission.js'

/**
 * A context exposing one fake Connection service.
 * @param {object} connection - the service value.
 * @returns {{ get: (name: string) => object }} the fake context.
 */
function contextWith(connection) {
  return { get: (name) => (name === 'connection' ? connection : undefined) }
}

test('a missing, empty, or opaque origin is admitted', () => {
  assert.equal(writeOriginAllowed(undefined, '127.0.0.1:1234'), true)
  assert.equal(writeOriginAllowed('', '127.0.0.1:1234'), true)
  assert.equal(writeOriginAllowed('null', '127.0.0.1:1234'), true)
})

test('a non-http(s) scheme is admitted (desktop and file URLs)', () => {
  assert.equal(writeOriginAllowed('dsh-app://app', '127.0.0.1:1234'), true)
  assert.equal(writeOriginAllowed('file://', '127.0.0.1:1234'), true)
})

test('an http(s) origin is admitted only when it matches the Host header', () => {
  assert.equal(writeOriginAllowed('http://127.0.0.1:1234', '127.0.0.1:1234'), true)
  assert.equal(writeOriginAllowed('https://127.0.0.1:1234', '127.0.0.1:1234'), true)
  assert.equal(writeOriginAllowed('http://127.0.0.1:9999', '127.0.0.1:1234'), false)
  assert.equal(writeOriginAllowed('http://evil.example', '127.0.0.1:1234'), false)
})

test('an unparsable origin is treated as opaque rather than foreign', () => {
  assert.equal(writeOriginAllowed('not a url', '127.0.0.1:1234'), true)
})

test('requestAdmission is open without a Connection service', () => {
  assert.equal(requestAdmission(undefined, {}), undefined)
  assert.equal(requestAdmission({ get: () => undefined }, {}), undefined)
})

test('a Connection service with neither admission method fails closed', () => {
  assert.equal(requestAdmission(contextWith({}), {}), 403)
  assert.equal(requestAdmission(contextWith({ createPeer: () => ({}) }), {}), 403)
})

test('0.3.x admit(): a Peer is admitted and a rejection keeps its status', () => {
  let seen
  const connection = {
    admit(input) {
      seen = input
      return { peer: { id: 'peer-1' } }
    },
  }
  assert.equal(requestAdmission(contextWith(connection), { cookie: 'a=b' }), undefined)
  assert.deepEqual(seen, { headers: { cookie: 'a=b' } })

  assert.equal(requestAdmission(contextWith({ admit: () => ({ rejection: 401 }) }), {}), 401)
  assert.equal(requestAdmission(contextWith({ admit: () => ({ rejection: 403 }) }), {}), 403)
  assert.equal(requestAdmission(contextWith({ admit: () => ({ rejection: 503 }) }), {}), 503)
})

test('0.2.x requestRejection(): the returned status is kept', () => {
  let seen
  const connection = {
    requestRejection(input) {
      seen = input
      return 403
    },
  }
  assert.equal(requestAdmission(contextWith(connection), { host: '127.0.0.1:1234' }), 403)
  assert.deepEqual(seen, { headers: { host: '127.0.0.1:1234' } })
  assert.equal(requestAdmission(contextWith({ requestRejection: () => undefined }), {}), undefined)
  assert.equal(requestAdmission(contextWith({ requestRejection: () => 'nope' }), {}), undefined)
})

test('admit() wins when a service exposes both shapes', () => {
  let legacyCalls = 0
  const connection = {
    admit: () => ({ rejection: 401 }),
    requestRejection: () => {
      legacyCalls += 1
      return undefined
    },
  }
  assert.equal(requestAdmission(contextWith(connection), {}), 401)
  assert.equal(legacyCalls, 0)
})

test('a throwing or malformed admission check fails closed or admits, never crashes', () => {
  assert.equal(requestAdmission(contextWith({
    admit: () => {
      throw new Error('admission exploded')
    },
  }), {}), 403)
  assert.equal(requestAdmission(contextWith({
    requestRejection: () => {
      throw new Error('legacy explosion')
    },
  }), {}), 403)
  // A bare number from admit() is accepted as the status.
  assert.equal(requestAdmission(contextWith({ admit: () => 403 }), {}), 403)
  // An unknown answer shape is treated as admitted, not as a rejection.
  assert.equal(requestAdmission(contextWith({ admit: () => ({ peer: null }) }), {}), undefined)
})
