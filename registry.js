/**
 * `@qeggs-dev/dsh-backend-resource` — the registry itself, free of Cordis and HTTP so
 * tests can drive it directly and a Host can reuse it.
 *
 * A "backend resource" is any JavaScript value a plugin keeps alive behind the
 * scenes: a socket, a worker thread, a file watcher, a child process, or a plain
 * object holding a timer. The producer hands the value plus one cancel callback
 * to {@link createResourceRegistry}; the registry owns identity, lifecycle
 * state, change notification, and the guarantee that the callback runs at most
 * once per record.
 *
 * @module @qeggs-dev/dsh-backend-resource/registry
 */

/** Lifecycle states a resource reports. */
export const RESOURCE_STATUS = Object.freeze({
  /** Held and usable; no cancel has been requested. */
  ACTIVE: 'active',
  /** Cancel was requested and its callback has not settled yet. */
  CANCELLING: 'cancelling',
  /** Closed successfully and removed from the registry. */
  CANCELLED: 'cancelled',
  /** `release()` removed the record without closing what it held. */
  RELEASED: 'released',
  /** The cancel callback threw; the record stays so the failure is visible. */
  FAILED: 'failed',
})

/** Default reason recorded when a caller supplies none. */
const DEFAULT_REASON = 'closed'

/** Default bound on {@link ResourceRegistry.dispose}, in milliseconds. */
const DEFAULT_DISPOSE_TIMEOUT_MS = 3_000

/**
 * A rejected resource operation. `code` is stable so a caller can branch
 * without matching message text.
 */
export class ResourceError extends Error {
  /**
   * @param {'invalid-spec' | 'unknown-resource' | 'disposed' | 'cancel-failed'} code - stable reason.
   * @param {string} message - human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ResourceError'
    this.code = code
  }
}

/**
 * Normalize a cancel reason.
 * @param {unknown} value - caller-supplied reason.
 * @returns {string} a non-empty, trimmed string.
 */
export function reasonText(value) {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  if (value instanceof Error && value.message.length > 0) return value.message
  return DEFAULT_REASON
}

/**
 * Best-effort type label for a held value, used as the row's fallback detail.
 * @param {unknown} value - the registered value.
 * @returns {string} 'null', 'array', a constructor name, or a `typeof` result.
 */
export function describeValueType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  const type = typeof value
  if (type === 'function' || type !== 'object') return type
  const ctor = /** @type {{ constructor?: unknown }} */ (value).constructor
  if (typeof ctor === 'function' && typeof ctor.name === 'string' && ctor.name.length > 0 && ctor.name !== 'Object') {
    return ctor.name
  }
  return 'object'
}

/**
 * A non-empty trimmed string, or undefined.
 * @param {unknown} value - candidate.
 * @returns {string | undefined} the trimmed text.
 */
function optionalText(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Normalize a kind into an id prefix: lowercase letters, digits and dashes only.
 * @param {unknown} value - producer-supplied kind.
 * @returns {string} a usable prefix.
 */
function normalizeKind(value) {
  const text = optionalText(value)
  if (text === undefined) return 'resource'
  const normalized = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  return normalized.length > 0 ? normalized : 'resource'
}

/**
 * One record's public projection. Never includes the held value.
 * @param {object} record - internal record.
 * @returns {object} a fresh view.
 */
function viewOf(record) {
  return {
    id: record.id,
    kind: record.kind,
    label: record.label,
    detail: record.detail,
    sessionId: record.sessionId,
    status: record.status,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    finishedAt: record.finishedAt,
    error: record.error,
    valueType: record.valueType,
  }
}

/**
 * Create one process-local resource registry.
 *
 * @param {object} [options] - injection points for tests.
 * @param {() => number} [options.now] - clock; defaults to `Date.now`.
 * @returns {object} the registry surface documented below.
 */
export function createResourceRegistry(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : Date.now

  /** @type {Map<string, object>} live or failed records, in registration order. */
  const records = new Map()
  /** @type {Set<() => void>} change observers. */
  const listeners = new Set()

  let sequence = 0
  let revision = 0
  let disposed = false

  /**
   * Bump the revision and notify every observer. A throwing observer must not
   * break registration or cancellation for anyone else.
   */
  function notify() {
    revision += 1
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Observers are advisory; the registry stays authoritative.
      }
    }
  }

  /**
   * The stable handle handed back by `register()`. It reads live record state
   * rather than a snapshot, so a caller holding it sees the real status.
   * @param {object} record - internal record.
   * @returns {object} the handle.
   */
  function handleFor(record) {
    if (record.handle !== undefined) return record.handle
    const settled = () => record.status === RESOURCE_STATUS.CANCELLED || record.status === RESOURCE_STATUS.RELEASED
    const handle = {
      id: record.id,
      value: record.value,
      get status() {
        return record.status
      },
      get error() {
        return record.error
      },
      // A handle outlives its record, so closing an already-closed resource
      // reports where it settled instead of raising "unknown resource".
      cancel: (reason) => (settled() ? Promise.resolve(record.status) : cancel(record.id, reason)),
      release: () => release(record.id),
      dispose: (reason) => cancel(record.id, reason ?? 'owner disposed'),
      // Metadata edits after the record is gone are a no-op, not an error: a
      // producer may refresh its label or timestamp right as a close lands.
      update: (patch) => (settled() ? false : update(record.id, patch)),
      touch: (at) => (settled() ? false : touch(record.id, at)),
    }
    record.handle = handle
    return handle
  }

  /**
   * Register one value and its cancel callback.
   * @param {object} spec - what to manage.
   * @param {unknown} spec.value - any JavaScript value to hold.
   * @param {string} spec.label - required one-line label shown to the user.
   * @param {string} [spec.kind] - category and id prefix; defaults to `resource`.
   * @param {string} [spec.detail] - optional second line.
   * @param {string} [spec.sessionId] - optional owning Session; absent means global.
   * @param {(reason: string) => void | Promise<void>} [spec.cancel] - closing callback.
   * @returns {object} the resource handle.
   */
  function register(spec) {
    if (disposed) {
      throw new ResourceError('disposed', 'the backend-resource registry has been disposed')
    }
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new ResourceError('invalid-spec', 'register() expects a spec object')
    }
    const label = optionalText(spec.label)
    if (label === undefined) {
      throw new ResourceError('invalid-spec', 'register() requires a non-empty `label`')
    }
    if (spec.cancel !== undefined && typeof spec.cancel !== 'function') {
      throw new ResourceError('invalid-spec', '`cancel` must be a function when supplied')
    }

    const kind = normalizeKind(spec.kind)
    const id = `${kind}-${++sequence}`
    const startedAt = clock()
    const value = spec.value
    const record = {
      id,
      kind,
      label,
      detail: optionalText(spec.detail),
      sessionId: optionalText(spec.sessionId),
      status: RESOURCE_STATUS.ACTIVE,
      startedAt,
      updatedAt: startedAt,
      finishedAt: undefined,
      error: undefined,
      reason: undefined,
      valueType: describeValueType(value),
      value,
      cancelFn: spec.cancel,
      pending: undefined,
      handle: undefined,
    }
    records.set(id, record)
    notify()
    return handleFor(record)
  }

  /**
   * Fresh views of every resource the filter admits.
   * @param {{ sessionId?: string }} [filter] - when given, keep global
   *   resources plus those owned by that Session.
   * @returns {object[]} views without the held values.
   */
  function list(filter) {
    const sessionId = filter === undefined ? undefined : optionalText(filter.sessionId)
    const views = []
    for (const record of records.values()) {
      if (sessionId !== undefined && record.sessionId !== undefined && record.sessionId !== sessionId) continue
      views.push(viewOf(record))
    }
    return views
  }

  /**
   * One resource including its held value, or undefined.
   * @param {string} id - resource id.
   * @returns {object | undefined} the view plus `value`.
   */
  function get(id) {
    const record = records.get(String(id))
    if (record === undefined) return undefined
    return { ...viewOf(record), value: record.value }
  }

  /**
   * Whether the registry still tracks this id.
   * @param {string} id - resource id.
   * @returns {boolean} true while tracked.
   */
  function has(id) {
    return records.has(String(id))
  }

  /** @type {object[]} cached views are not kept; this is a convenience read. */
  function entries() {
    return [...records.values()].map((record) => ({ ...viewOf(record), value: record.value }))
  }

  /**
   * Change one tracked resource's display metadata after registration: its
   * label, its detail line, or the timestamp the Client counts elapsed time
   * from. A producer calls this when the truth it registered changes — a pool
   * that grew, a socket that reconnected, a connection reused just now.
   * @param {string} id - resource id.
   * @param {object} patch - fields to replace; omitted fields stay put.
   * @param {string} [patch.label] - new non-empty one-line label.
   * @param {string | null} [patch.detail] - new detail; `null` clears it.
   * @param {number} [patch.startedAt] - epoch milliseconds; resets the timer.
   * @returns {boolean} whether anything visible changed.
   */
  function update(id, patch) {
    const record = records.get(String(id))
    if (record === undefined) {
      throw new ResourceError('unknown-resource', `no backend resource with id "${String(id)}"`)
    }
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ResourceError('invalid-spec', 'update() expects a patch object')
    }
    let changed = false
    if (patch.label !== undefined) {
      const label = optionalText(patch.label)
      if (label === undefined) throw new ResourceError('invalid-spec', '`label` cannot be blank')
      if (label !== record.label) {
        record.label = label
        changed = true
      }
    }
    if (Object.hasOwn(patch, 'detail')) {
      const detail = optionalText(patch.detail)
      if (detail !== record.detail) {
        record.detail = detail
        changed = true
      }
    }
    if (patch.startedAt !== undefined) {
      if (!Number.isFinite(patch.startedAt)) {
        throw new ResourceError('invalid-spec', '`startedAt` must be epoch milliseconds')
      }
      if (patch.startedAt !== record.startedAt) {
        record.startedAt = patch.startedAt
        changed = true
      }
    }
    if (changed) {
      record.updatedAt = clock()
      notify()
    }
    return changed
  }

  /**
   * Reset one resource's elapsed-time anchor to now, or to an explicit epoch
   * timestamp. Shorthand for {@link update} with `startedAt`.
   * @param {string} id - resource id.
   * @param {number} [at] - epoch milliseconds; defaults to now.
   * @returns {boolean} whether the anchor moved.
   */
  function touch(id, at) {
    return update(id, { startedAt: Number.isFinite(at) ? at : clock() })
  }

  /**
   * Close one resource through its own callback, then stop tracking it.
   * Repeated calls while cancel is in flight resolve at once with
   * `cancelling`; a second cancel never invokes the callback again.
   * @param {string} id - resource id.
   * @param {unknown} [reason] - why it is closing.
   * @returns {Promise<string>} the status it settled at.
   */
  function cancel(id, reason) {
    const record = records.get(String(id))
    if (record === undefined) {
      return Promise.reject(new ResourceError('unknown-resource', `no backend resource with id "${String(id)}"`))
    }
    if (record.status === RESOURCE_STATUS.CANCELLING) return Promise.resolve(RESOURCE_STATUS.CANCELLING)
    if (record.status !== RESOURCE_STATUS.ACTIVE && record.status !== RESOURCE_STATUS.FAILED) {
      return Promise.resolve(record.status)
    }

    const text = reasonText(reason)
    record.status = RESOURCE_STATUS.CANCELLING
    record.reason = text
    record.error = undefined
    record.updatedAt = clock()
    notify()

    const pending = (async () => {
      if (record.cancelFn !== undefined) await record.cancelFn(text)
      records.delete(record.id)
      record.status = RESOURCE_STATUS.CANCELLED
      record.finishedAt = clock()
      record.updatedAt = record.finishedAt
      record.pending = undefined
      notify()
      return RESOURCE_STATUS.CANCELLED
    })().catch((error) => {
      record.status = RESOURCE_STATUS.FAILED
      record.error = error instanceof Error ? error.message : String(error)
      record.updatedAt = clock()
      record.pending = undefined
      notify()
      throw error instanceof ResourceError
        ? error
        : new ResourceError('cancel-failed', record.error)
    })

    record.pending = pending
    return pending
  }

  /**
   * Stop tracking one record. Internal callers may drop a record whose cancel
   * callback is still running (dispose past its bound) — the callback's own
   * settlement then updates a record nobody lists.
   * @param {object} record - internal record.
   * @returns {boolean} whether it was still tracked.
   */
  function drop(record) {
    if (records.get(record.id) !== record) return false
    records.delete(record.id)
    return true
  }

  /**
   * Stop tracking a resource without running its cancel callback. Use this when
   * the held value is already gone, or when ownership moves elsewhere.
   * @param {string} id - resource id.
   * @returns {boolean} whether a record was released.
   */
  function release(id) {
    const record = records.get(String(id))
    if (record === undefined || record.status === RESOURCE_STATUS.CANCELLING) return false
    drop(record)
    record.status = RESOURCE_STATUS.RELEASED
    record.finishedAt = clock()
    record.updatedAt = record.finishedAt
    notify()
    return true
  }

  /**
   * Cancel every tracked resource, settling once each callback finishes.
   * Individual callback failures stay on their records.
   * @param {unknown} [reason] - forwarded to every callback.
   * @returns {Promise<number>} how many records settled as `cancelled`.
   */
  function cancelAll(reason) {
    const ids = [...records.keys()]
    return Promise.allSettled(ids.map((id) => cancel(id, reason))).then((results) =>
      results.filter((result) => result.status === 'fulfilled' && result.value === RESOURCE_STATUS.CANCELLED).length,
    )
  }

  /**
   * Observe every change to the visible set. Listeners re-read `list()`
   * rather than receiving a delta, so a missed notification stays harmless.
   * @param {() => void} listener - called after each change.
   * @returns {() => void} disposer.
   */
  function onChange(listener) {
    if (typeof listener !== 'function') throw new ResourceError('invalid-spec', 'onChange() expects a function')
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /**
   * Cancel everything, then refuse further registrations. Whatever is still
   * held when the bound expires is released so no reference outlives the
   * registry; a callback that is still running is not awaited past the bound.
   * @param {unknown} [reason] - closing reason for every callback.
   * @param {number} [timeoutMs] - upper bound; 0 waits without a bound.
   * @returns {Promise<void>} settles after cleanup.
   */
  async function dispose(reason, timeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS) {
    if (disposed) return
    disposed = true
    const settled = cancelAll(reason ?? 'registry disposed')
    if (timeoutMs > 0) {
      let timer
      const bound = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      })
      await Promise.race([settled, bound])
      clearTimeout(timer)
    } else {
      await settled
    }
    for (const id of [...records.keys()]) release(id)
    for (const record of [...records.values()]) {
      if (!drop(record)) continue
      record.status = RESOURCE_STATUS.RELEASED
      record.finishedAt = clock()
      record.updatedAt = record.finishedAt
    }
    listeners.clear()
    notify()
  }

  return {
    register,
    list,
    get,
    has,
    entries,
    update,
    touch,
    cancel,
    release,
    cancelAll,
    onChange,
    dispose,
    get size() {
      return records.size
    },
    get revision() {
      return revision
    },
    get disposed() {
      return disposed
    },
  }
}
