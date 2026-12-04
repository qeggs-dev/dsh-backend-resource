/**
 * The distribution archives must be readable by standard tools, so the writers
 * are checked against the formats themselves: ustar block headers and ZIP local
 * file headers with a matching CRC.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { buildTgz, buildZip, crc32 } from '../lib/archive.js'

/**
 * Parse an uncompressed tar back into entries.
 * @param {Buffer} tar - archive bytes.
 * @returns {Array<{ path: string, data: Buffer }>} entries in order.
 */
function readTar(tar) {
  const entries = []
  let offset = 0
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512)
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/u, '')
    if (name === '') break
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/u, '').trim(), 8)
    assert.equal(header.subarray(257, 262).toString('utf8'), 'ustar')
    const start = offset + 512
    entries.push({ path: name, data: tar.subarray(start, start + size) })
    offset = start + Math.ceil(size / 512) * 512
  }
  return entries
}

/**
 * Parse a stored ZIP back into entries, verifying each CRC as it goes.
 * @param {Buffer} zip - archive bytes.
 * @returns {Array<{ path: string, data: Buffer }>} entries in order.
 */
function readZip(zip) {
  const entries = []
  let offset = 0
  while (offset + 30 <= zip.byteLength && zip.readUInt32LE(offset) === 0x04034B50) {
    const method = zip.readUInt16LE(offset + 8)
    const checksum = zip.readUInt32LE(offset + 14)
    const size = zip.readUInt32LE(offset + 18)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    assert.equal(method, 0, 'entries are stored, not deflated')
    const nameStart = offset + 30
    const path = zip.subarray(nameStart, nameStart + nameLength).toString('utf8')
    const dataStart = nameStart + nameLength + extraLength
    const data = zip.subarray(dataStart, dataStart + size)
    assert.equal(crc32(data), checksum, `CRC mismatch for ${path}`)
    entries.push({ path, data })
    offset = dataStart + size
  }
  return entries
}

test('the tgz carries package-prefixed entries that install_bundle can unpack', () => {
  const tgz = buildTgz([
    { path: 'package/package.json', data: '{"name":"x"}' },
    { path: 'package/lib/a.js', data: 'export const a = 1\n' },
  ])
  assert.equal(tgz.subarray(0, 2).toString('hex'), '1f8b')
  const entries = readTar(zlib.gunzipSync(tgz))
  assert.deepEqual(entries.map((entry) => entry.path), ['package/package.json', 'package/lib/a.js'])
  assert.equal(entries[0].data.toString('utf8'), '{"name":"x"}')
  assert.equal(entries[1].data.toString('utf8'), 'export const a = 1\n')
})

test('the tar pads entries to 512-byte blocks and ends with two empty blocks', () => {
  const tar = zlib.gunzipSync(buildTgzBuffer())
  const block = readTar(tar)
  assert.equal(block.length, 1)
  assert.equal(block[0].data.byteLength, 513)
  assert.equal(tar.subarray(tar.byteLength - 1024).every((byte) => byte === 0), true)
})

/**
 * A tgz with one 513-byte payload, used for the padding assertions.
 * @returns {Buffer} the gzip bytes.
 */
function buildTgzBuffer() {
  return buildTgz([{ path: 'package/big.bin', data: Buffer.alloc(513, 7) }])
}

test('the zip stores UTF-8 names and CRC-checked bytes', () => {
  const zip = buildZip([
    { path: 'SKILL.md', data: '# 安装\n' },
    { path: 'bundle.tgz', data: Buffer.from([1, 2, 3, 4]) },
  ], new Date(2026, 0, 2, 3, 4, 6))
  assert.equal(zip.readUInt32LE(0), 0x04034B50)
  const entries = readZip(zip)
  assert.deepEqual(entries.map((entry) => entry.path), ['SKILL.md', 'bundle.tgz'])
  assert.equal(entries[0].data.toString('utf8'), '# 安装\n')
  assert.equal(entries[1].data.byteLength, 4)
})

test('crc32 matches the standard check value for "123456789"', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xCBF43926)
})
