/**
 * Origin admission matrix for the write route.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestAdmission, writeOriginAllowed } from '../lib/admission.js'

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

test('requestAdmission forwards the headers and keeps 401/403', () => {
  let seen
  const connection = {
    requestRejection(input) {
      seen = input
      return 401
    },
  }
  assert.equal(requestAdmission({ get: () => connection }, { cookie: 'a=b' }), 401)
  assert.deepEqual(seen, { headers: { cookie: 'a=b' } })
})

test('any non-status answer counts as admitted, a throw fails closed', () => {
  assert.equal(requestAdmission({ get: () => ({ requestRejection: () => undefined }) }, {}), undefined)
  assert.equal(requestAdmission({ get: () => ({ requestRejection: () => 'nope' }) }, {}), undefined)
  assert.equal(requestAdmission({
    get: () => ({
      requestRejection: () => {
        throw new Error('boom')
      },
    }),
  }, {}), 403)
})
