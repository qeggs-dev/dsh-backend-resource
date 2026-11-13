/**
 * Direct tests for the resource registry — the part that carries the
 * guarantees, so it is exercised without Cordis or HTTP.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { createResourceRegistry, describeValueType, RESOURCE_STATUS, ResourceError } from '../registry.js'

/** A registry with a controllable clock. */
function harness() {
  let time = 1_000
  const registry = createResourceRegistry({ now: () => time })
  return {
    registry,
    advance(ms) {
      time += ms
      return time
    },
  }
}

test('register assigns <kind>-N ids and keeps registration order', () => {
  const { registry } = harness()
  const first = registry.register({ kind: 'socket', label: 'Live log socket', value: { open: true } })
  const second = registry.register({ label: 'Timer', value: 1 })
  const third = registry.register({ kind: 'Socket Server', label: 'Bus', value: () => {} })

  assert.equal(first.id, 'socket-1')
  assert.equal(second.id, 'resource-2')
  assert.equal(third.id, 'socket-server-3')
  assert.deepEqual(registry.list().map((view) => view.id), ['socket-1', 'resource-2', 'socket-server-3'])
  assert.equal(registry.size, 3)
})

test('views never expose the held value, but get() does', () => {
  const { registry } = harness()
  const value = { secret: 42 }
  const handle = registry.register({ kind: 'map', label: 'Cache', value, detail: 'entries: 3' })

  const [view] = registry.list()
  assert.equal(Object.hasOwn(view, 'value'), false)
  assert.equal(view.valueType, 'object')
  assert.equal(view.detail, 'entries: 3')
  assert.equal(view.status, RESOURCE_STATUS.ACTIVE)
  assert.equal(handle.value, value)
  assert.equal(registry.get(handle.id).value, value)
})

test('rejects malformed specs before allocating an id', () => {
  const { registry } = harness()
  assert.throws(() => registry.register(null), (error) => error.code === 'invalid-spec')
  assert.throws(() => registry.register({ label: '   ' }), (error) => error.code === 'invalid-spec')
  assert.throws(() => registry.register({ label: 'x', cancel: 'nope' }), (error) => error.code === 'invalid-spec')
  assert.throws(() => registry.onChange('nope'), (error) => error.code === 'invalid-spec')
  assert.equal(registry.size, 0)
})

test('cancel runs the callback once with the reason, then stops tracking', async () => {
  const { registry, advance } = harness()
  const calls = []
  const handle = registry.register({
    kind: 'worker',
    label: 'Index worker',
    value: { alive: true },
    cancel: async (reason) => {
      calls.push(reason)
    },
  })

  advance(500)
  const status = await registry.cancel(handle.id, 'user clicked close')
  assert.equal(status, RESOURCE_STATUS.CANCELLED)
  assert.deepEqual(calls, ['user clicked close'])
  assert.equal(registry.size, 0)
  assert.equal(handle.status, RESOURCE_STATUS.CANCELLED)
  assert.deepEqual(registry.list(), [])

  // A handle outlives its record: closing again reports where it settled, and
  // the callback is not reached a second time.
  assert.equal(await handle.cancel(), RESOURCE_STATUS.CANCELLED)
  assert.deepEqual(calls, ['user clicked close'])
  await assert.rejects(registry.cancel(handle.id), (error) => error.code === 'unknown-resource')
})

test('second cancel while closing resolves as cancelling and does not re-enter', async () => {
  const { registry } = harness()
  let release
  let calls = 0
  const handle = registry.register({
    label: 'Slow close',
    value: {},
    cancel: () => {
      calls += 1
      return new Promise((resolve) => {
        release = resolve
      })
    },
  })

  const first = registry.cancel(handle.id)
  assert.equal(await registry.cancel(handle.id), RESOURCE_STATUS.CANCELLING)
  assert.equal(registry.list()[0].status, RESOURCE_STATUS.CANCELLING)
  release()
  assert.equal(await first, RESOURCE_STATUS.CANCELLED)
  assert.equal(calls, 1)
})

test('a throwing cancel keeps the record, reports the error, and allows a retry', async () => {
  const { registry } = harness()
  let attempt = 0
  const handle = registry.register({
    label: 'Flaky close',
    value: {},
    cancel: () => {
      attempt += 1
      if (attempt === 1) throw new Error('socket already half-closed')
    },
  })

  await assert.rejects(registry.cancel(handle.id), (error) => {
    assert.ok(error instanceof ResourceError)
    assert.equal(error.code, 'cancel-failed')
    assert.match(error.message, /half-closed/)
    return true
  })

  const [row] = registry.list()
  assert.equal(row.status, RESOURCE_STATUS.FAILED)
  assert.match(row.error, /half-closed/)
  assert.equal(handle.status, RESOURCE_STATUS.FAILED)

  assert.equal(await registry.cancel(handle.id), RESOURCE_STATUS.CANCELLED)
  assert.equal(attempt, 2)
  assert.deepEqual(registry.list(), [])
})

test('cancel without a callback simply stops tracking', async () => {
  const { registry } = harness()
  const handle = registry.register({ label: 'Passive value', value: 7 })
  assert.equal(await registry.cancel(handle.id), RESOURCE_STATUS.CANCELLED)
  assert.equal(registry.size, 0)
})

test('update replaces label, detail, and the elapsed-time anchor', () => {
  const { registry, advance } = harness()
  const handle = registry.register({ kind: 'pool', label: 'Pool', detail: '0 connections', value: {} })

  assert.equal(handle.update({ detail: '3 connections' }), true)
  assert.equal(registry.list()[0].detail, '3 connections')
  assert.equal(handle.update({ detail: '3 connections' }), false)
  assert.equal(handle.update({ label: 'Connection pool' }), true)
  assert.equal(registry.list()[0].label, 'Connection pool')
  assert.equal(handle.update({ detail: null }), true)
  assert.equal(registry.list()[0].detail, undefined)

  advance(5_000)
  const before = registry.list()[0].startedAt
  assert.equal(handle.touch(), true)
  assert.notEqual(registry.list()[0].startedAt, before)
  assert.equal(handle.touch(1_234), true)
  assert.equal(registry.list()[0].startedAt, 1_234)
})

test('update rejects blank labels, bad timestamps, and unknown ids', () => {
  const { registry } = harness()
  const handle = registry.register({ label: 'x', value: {} })
  assert.throws(() => handle.update({ label: '   ' }), (error) => error.code === 'invalid-spec')
  assert.throws(() => handle.update({ startedAt: 'soon' }), (error) => error.code === 'invalid-spec')
  assert.throws(() => handle.update(null), (error) => error.code === 'invalid-spec')
  assert.throws(() => registry.update('nope', { label: 'y' }), (error) => error.code === 'unknown-resource')
})

test('update notifies observers once, and a settled handle stops updating', async () => {
  const { registry } = harness()
  let changes = 0
  registry.onChange(() => {
    changes += 1
  })
  const handle = registry.register({ label: 'x', value: {} })
  assert.equal(changes, 1)
  handle.update({ detail: 'y' })
  assert.equal(changes, 2)
  handle.update({ detail: 'y' })
  assert.equal(changes, 2)

  await handle.cancel()
  assert.equal(handle.update({ label: 'z' }), false)
  assert.equal(handle.touch(), false)
})

test('release stops tracking without running the cancel callback', () => {
  const { registry } = harness()
  let calls = 0
  const handle = registry.register({
    label: 'Ownership moved',
    value: {},
    cancel: () => {
      calls += 1
    },
  })

  assert.equal(registry.release(handle.id), true)
  assert.equal(calls, 0)
  assert.equal(registry.size, 0)
  assert.equal(handle.status, RESOURCE_STATUS.RELEASED)
  assert.equal(registry.release(handle.id), false)
})

test('list filters to one Session plus globally owned resources', () => {
  const { registry } = harness()
  registry.register({ label: 'global', value: {} })
  registry.register({ label: 'mine', value: {}, sessionId: 'session-a' })
  registry.register({ label: 'other', value: {}, sessionId: 'session-b' })

  assert.deepEqual(registry.list({ sessionId: 'session-a' }).map((row) => row.label), ['global', 'mine'])
  assert.deepEqual(registry.list({ sessionId: 'session-b' }).map((row) => row.label), ['global', 'other'])
  assert.equal(registry.list().length, 3)
})

test('cancelAll settles every resource and counts completed closes', async () => {
  const { registry } = harness()
  const closed = []
  registry.register({ label: 'a', value: {}, cancel: () => closed.push('a') })
  registry.register({ label: 'b', value: {}, cancel: () => closed.push('b') })

  const count = await registry.cancelAll('plugin unloading')
  assert.equal(count, 2)
  assert.deepEqual(closed.sort(), ['a', 'b'])
  assert.equal(registry.size, 0)
})

test('change listeners fire per change and stop after unsubscribe', async () => {
  const { registry } = harness()
  let changes = 0
  const dispose = registry.onChange(() => {
    changes += 1
  })

  const handle = registry.register({ label: 'watched', value: {} })
  assert.equal(changes, 1)
  assert.ok(registry.revision > 0)

  await registry.cancel(handle.id)
  assert.equal(changes, 3) // cancelling, cancelled
  dispose()
  registry.register({ label: 'after', value: {} })
  assert.equal(changes, 3)
})

test('a throwing observer cannot break registration', () => {
  const { registry } = harness()
  registry.onChange(() => {
    throw new Error('observer bug')
  })
  const handle = registry.register({ label: 'still registered', value: {} })
  assert.equal(registry.has(handle.id), true)
})

test('dispose cancels everything, releases stragglers, and refuses new work', async () => {
  const { registry } = harness()
  let closed = 0
  registry.register({ label: 'closes', value: {}, cancel: () => { closed += 1 } })
  registry.register({
    label: 'hangs',
    value: {},
    cancel: () => new Promise(() => {}),
  })

  await registry.dispose('test teardown', 50)
  assert.equal(closed, 1)
  assert.equal(registry.size, 0)
  assert.equal(registry.disposed, true)
  assert.throws(() => registry.register({ label: 'late', value: {} }), (error) => error.code === 'disposed')
})

test('describeValueType names the constructors a producer is likely to hold', () => {
  assert.equal(describeValueType(null), 'null')
  assert.equal(describeValueType([1]), 'array')
  assert.equal(describeValueType(new Map()), 'Map')
  assert.equal(describeValueType(() => {}), 'function')
  assert.equal(describeValueType('text'), 'string')
  assert.equal(describeValueType({}), 'object')
})
