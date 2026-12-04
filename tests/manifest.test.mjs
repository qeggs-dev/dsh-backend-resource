/**
 * Manifest consistency: the three places the package name appears must agree,
 * and every published resource must exist.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const read = (relative) => fs.readFile(path.join(root, relative), 'utf8')
const manifest = JSON.parse(await read('package.json'))

test('package name matches the patch row and the client loader id', async () => {
  assert.match(manifest.name, /^@[a-z0-9-]+\/[a-z0-9-]+$/u)

  const patch = await read('cordis.patch.yml')
  const patchNames = [...patch.matchAll(/name:\s*'([^']+)'/gu)].map((match) => match[1])
  assert.deepEqual(patchNames, [manifest.name])

  const client = await read('client.js')
  const loaderId = /__ModuleLoader__\.load\(\{\s*\n\s*id:\s*'([^']+)'/u.exec(client)?.[1]
  assert.equal(loaderId, manifest.name)
})

test('the patch inserts exactly one row with a stable id', async () => {
  const patch = await read('cordis.patch.yml')
  const ids = [...patch.matchAll(/id:\s*([A-Za-z0-9._-]+)/gu)].map((match) => match[1])
  assert.deepEqual(ids, ['backend-resource'])
})

test('every file the manifest publishes exists', async () => {
  for (const entry of manifest.files) {
    if (entry.includes('*')) continue
    await assert.doesNotReject(fs.access(path.join(root, entry)), `missing ${entry}`)
  }
  for (const [subpath, target] of Object.entries(manifest.exports)) {
    if (subpath.includes('*')) continue
    assert.equal(typeof target, 'string')
    await assert.doesNotReject(fs.access(path.join(root, target)), `missing export ${subpath}`)
  }
})

test('locales carry a title and a description for the plugin manager', async () => {
  for (const locale of ['en', 'zh']) {
    const dictionary = JSON.parse(await read(`locale/${locale}.json`))
    assert.equal(typeof dictionary.meta?.title, 'string')
    assert.equal(typeof dictionary.meta?.description, 'string')
    assert.ok(dictionary.meta.title.length > 0)
    assert.ok(dictionary.meta.description.length > 0)
  }
})

test('the icon is a small original SVG', async () => {
  const icon = await fs.readFile(path.join(root, 'icon.svg'))
  assert.ok(icon.byteLength > 0 && icon.byteLength < 256 * 1024)
  assert.match(icon.toString('utf8'), /^<svg[\s>]/u)
})

test('the license is MIT under the Qeggs copyright', async () => {
  const license = await read('LICENSE')
  assert.match(license, /^MIT License/u)
  assert.match(license, /Copyright \(c\) 2026 Qeggs/u)
})
