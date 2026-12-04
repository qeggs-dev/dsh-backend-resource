/**
 * `@qeggs-dev/dsh-backend-resource` — managed background resources for the Host.
 *
 * Background jobs answer "what work is the model running?", and `ctx.jobs`
 * gives that work an id, a lifecycle, and a way to stop it. This plugin does the
 * same for everything else a plugin keeps alive across calls: sockets, workers,
 * watchers, child processes, or a plain object holding a timer. A plugin hands
 * over **any JavaScript value plus one cancel callback** and gets back a
 * handle; the registry owns identity, lifecycle state, change notifications,
 * and the guarantee that the callback runs at most once.
 *
 * Two surfaces share one registry:
 * - `ctx.backendResources` for other Host plugins (see `docs/usage.md`);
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
 * @module @qeggs-dev/dsh-backend-resource
 */

import { createResourceRegistry, ResourceError, RESOURCE_STATUS } from './registry.js'
import { installRoutes } from './lib/routes.js'

export { ResourceError, RESOURCE_STATUS } from './registry.js'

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

  ctx.inject(['webServer'], (scoped) => {
    installRoutes(scoped, registry)
  })
}
