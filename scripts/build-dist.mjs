/**
 * Build the distribution artifacts for this plugin.
 *
 * Inputs are tracked sources (`SKILL.md`, this script, the package itself);
 * outputs go to `dist/`:
 *
 * - `qeggs-dev-dsh-backend-resource-<version>.tgz` — installable with
 *   `plugin_manager` `install_bundle`;
 * - `dsh-backend-resource-<version>.zip` — the install skill, the README, and
 *   that tgz, so one download carries both instructions and the bundle.
 *
 * Both archives are written directly instead of shelling out to `npm pack` or
 * `zip`: a package-manager or shell spawn is unavailable in some confined
 * sessions, and the file list here is exactly the runtime set the manifest
 * publishes.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { buildTgz, buildZip } from '../lib/archive.js'

const root = path.resolve(import.meta.dirname, '..')
const dist = path.join(root, 'dist')
const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
const version = String(manifest.version)
const basename = String(manifest.name).replace(/^@/u, '').replace(/\//gu, '-')
const repo = String(manifest.name).split('/')[1]

/** Files published as they are. */
const FILES = [
  'package.json',
  'index.js',
  'registry.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'LICENSE',
]
/** Directories published whole, minus maps and hidden files. */
const DIRECTORIES = ['lib', 'locale', 'docs']

/**
 * List every regular file below one directory, as POSIX paths.
 * @param {string} relative - directory relative to the package root.
 * @returns {Promise<string[]>} sorted package-relative paths.
 */
async function walk(relative) {
  const absolute = path.join(root, relative)
  const entries = await fs.readdir(absolute, { withFileTypes: true })
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const collected = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const nested = path.posix.join(relative.split(path.sep).join('/'), entry.name)
    if (entry.isDirectory()) {
      collected.push(...await walk(nested))
      continue
    }
    if (!entry.isFile() || nested.endsWith('.map')) continue
    collected.push(nested)
  }
  return collected
}

const files = []
for (const name of FILES) {
  files.push({ path: name, data: await fs.readFile(path.join(root, name)) })
}
for (const directory of DIRECTORIES) {
  for (const relative of await walk(directory)) {
    files.push({ path: relative, data: await fs.readFile(path.join(root, relative)) })
  }
}
files.sort((left, right) => (left.path < right.path ? -1 : 1))

await fs.mkdir(dist, { recursive: true })

const tgz = buildTgz(files.map((file) => ({ path: `package/${file.path}`, data: file.data })))
const tgzName = `${basename}-${version}.tgz`
const tgzPath = path.join(dist, tgzName)
await fs.writeFile(tgzPath, tgz)

const zip = buildZip([
  { path: 'SKILL.md', data: await fs.readFile(path.join(root, 'SKILL.md')) },
  { path: 'README.md', data: await fs.readFile(path.join(root, 'README.md')) },
  { path: tgzName, data: tgz },
])
const zipName = `${repo}-${version}.zip`
const zipPath = path.join(dist, zipName)
await fs.writeFile(zipPath, zip)

console.log(`plugin tgz: ${tgzPath} (${tgz.byteLength} bytes, ${files.length} files)`)
console.log(`skill zip : ${zipPath} (${zip.byteLength} bytes)`)
