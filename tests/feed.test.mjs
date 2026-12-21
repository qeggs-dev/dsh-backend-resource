/**
 * Client transport: the resource list must be event-driven. These tests load
 * client.js in a VM, exercise its long-poll feed with fake fetch/timers, and
 * guard the source against reintroducing a fixed communication poll.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadFeed() {
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(definition) { loaded = definition } } },
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(source, context, { filename: 'client.js' })
  assert.ok(loaded !== null, 'client.js must register with the module loader')
  return vm.runInContext('createResourceFeed', context)
}

const createResourceFeed = loadFeed()

/** A promise whose resolver is exposed. */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function setup() {
  const calls = []
  const snapshots = []
  const errors = []
  const timers = []
  const feed = createResourceFeed({
    sessionId: 's1',
    fetchImpl(url, init) {
      const request = deferred()
      calls.push({ url, init, ...request })
      return request.promise
    },
    onSnapshot(payload) { snapshots.push(payload) },
    onError(error) { errors.push(error) },
    setTimeoutImpl(fn, ms) {
      const timer = { fn, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimeoutImpl(timer) {
      timer.cleared = true
    },
    AbortControllerImpl: AbortController,
  })
  return { feed, calls, snapshots, errors, timers }
}

function respond(call, payload) {
  call.resolve({ ok: true, status: 200, json: async () => payload })
}

const payload = (revision, resources = []) => ({ ok: true, token: 't1', revision, resources })

test('the feed holds one long poll and resumes with the last revision', async () => {
  const { feed, calls, snapshots, timers } = setup()
  feed.start()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/backend-resource/events?session=s1')

  respond(calls[0], payload(1, [{ id: 'socket-1', label: 'socket', status: 'active' }]))
  await flush()
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].revision, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, '/backend-resource/events?session=s1&rev=1')
  assert.equal(timers.length, 0, 'no timer may be scheduled while the stream is healthy')

  respond(calls[1], payload(2, [
    { id: 'socket-1', label: 'socket', status: 'active' },
    { id: 'pool-2', label: 'pool', status: 'active' },
  ]))
  await flush()
  assert.equal(snapshots.length, 2)
  assert.equal(calls[2].url, '/backend-resource/events?session=s1&rev=2')
  feed.stop()
})

test('an unchanged heartbeat snapshot is not redelivered', async () => {
  const { feed, calls, snapshots } = setup()
  feed.start()
  respond(calls[0], payload(1))
  await flush()
  assert.equal(snapshots.length, 1)

  respond(calls[1], payload(1))
  await flush()
  assert.equal(snapshots.length, 1)
  assert.equal(calls.length, 3)
  feed.stop()
})

test('a failure retries with one-shot backoff, and recovery redelivers the same state', async () => {
  const { feed, calls, snapshots, errors, timers } = setup()
  feed.start()
  const first = payload(1, [{ id: 'socket-1', label: 'socket', status: 'active' }])
  respond(calls[0], first)
  await flush()
  assert.equal(snapshots.length, 1)

  calls[1].reject(new Error('offline'))
  await flush()
  assert.equal(errors.length, 1)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 1000)
  assert.equal(calls.length, 2, 'no request may be sent before the retry timer fires')

  timers[0].fn()
  await flush()
  assert.equal(calls.length, 3)
  // A reconnect asks for a fresh snapshot (no rev): the Host may have restarted
  // with a new activation whose revision restarted at zero.
  assert.equal(calls[2].url, '/backend-resource/events?session=s1')

  // The UI dropped its rows on error, so the same snapshot must be delivered
  // again once the connection recovers.
  respond(calls[2], first)
  await flush()
  assert.equal(snapshots.length, 2)
  feed.stop()
})

test('backoff doubles and caps at 15 seconds', async () => {
  const { feed, calls, timers } = setup()
  feed.start()
  const expected = [1000, 2000, 4000, 8000, 15000, 15000]
  for (let index = 0; index < expected.length; index += 1) {
    calls[index].reject(new Error(`fail ${index}`))
    await flush()
    assert.equal(timers[index].ms, expected[index])
    timers[index].fn()
    await flush()
  }
  assert.equal(calls.length, expected.length + 1)
  feed.stop()
})

test('stop aborts the held request and ignores a late snapshot', async () => {
  const { feed, calls, snapshots } = setup()
  feed.start()
  const pending = calls[0]
  feed.stop()
  assert.equal(pending.init.signal.aborted, true)

  respond(pending, payload(1))
  await flush()
  assert.equal(snapshots.length, 0)
  assert.equal(calls.length, 1)
})

test('stop cancels a pending retry timer', async () => {
  const { feed, calls, timers } = setup()
  feed.start()
  calls[0].reject(new Error('offline'))
  await flush()
  assert.equal(timers.length, 1)
  feed.stop()
  assert.equal(timers[0].cleared, true)
  assert.equal(calls.length, 1)
})

test('the client has no fixed communication poll; only the open-panel clock remains', () => {
  assert.ok(!/POLL_MS/.test(source), 'POLL_MS must stay removed')
  assert.ok(!/setInterval\(tick/.test(source), 'the 2 s registry poll must stay removed')
  assert.ok(!/readState\(/.test(source), 'the client must not request /state in a loop')
  const intervals = source.match(/setInterval\(/g) ?? []
  assert.equal(intervals.length, 1, 'only the elapsed-time clock may use setInterval')
  assert.match(source, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 1_000\)/)
  assert.match(source, /createResourceFeed\(\{/)
  assert.match(source, /return \(\) => feed\.stop\(\)/)
})
