---
name: dsh-backend-resource
description: Install and verify the Background resources plugin (@qeggs-dev/dsh-backend-resource), which lets Host plugins register any JavaScript value with one cancel callback and manage the live set in a closable list beside the session title. Use when a session needs the ctx.backendResources registry, the resource list UI, or must install or verify this plugin.
---

# Background resources

`@qeggs-dev/dsh-backend-resource` adds one Host service and one Client control:

- `ctx.backendResources` — `register({ value, label, kind?, detail?, sessionId?, cancel? })`
  returns a handle; the registry owns `<kind>-N` ids, lifecycle state, change
  notifications, and guarantees the cancel callback runs at most once.
- A counter chip beside the session title that opens a closable panel listing
  the live resources, with per-row close / retry / remove.

Nothing is registered by the plugin itself: the control stays hidden until a
producer registers its first resource.

## Install

1. Unzip the skill bundle and find the `.tgz` archive beside this file.
2. Install it with `plugin_manager` `action: install_bundle` and the absolute
   `.tgz` path as `target`. From a checkout, pass its absolute directory; from
   GitHub, `github:qeggs-dev/dsh-backend-resource` works too.
3. Read the install result. `application: applied` means the change is live;
   `restart-required` means the Host must be restarted first. Installing plugin
   code needs full access or an approved prompt.

## Verify

1. `node --test --test-isolation=none "tests/*.test.mjs"` — the registry, route
   admission, and manifest tests must pass.
2. `plugin_manager` `list_plugins`: a row with patch id `backend-resource` must
   report `fiberPhase: active`.
3. `GET /backend-resource/state` and `GET /backend-resource/events` must answer 401/403 to a bare `curl` on
   loopback (the Web carrier's browser credential is required) and 200 to the
   GUI's own fetch.
4. Register one value from a producer plugin (see `docs/usage.md`), open the
   panel, and close the row: the value's cancel callback must run once and the
   row must disappear.

## Use

Read `docs/usage.md` for the service and handle API, `docs/configuration.md` for
the row config, and `docs/boundaries.md` before relying on unload timeouts or
session visibility.
