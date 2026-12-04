/**
 * Minimal, dependency-free archive writers for the distribution build.
 *
 * The build runs inside confined sessions where spawning a package manager is
 * unreliable, so the `.tgz` and the skill-bundle `.zip` are written directly:
 * a ustar tarball through `zlib.gzipSync`, and a stored (uncompressed) ZIP with
 * UTF-8 names. Both are read back by `tests/archive.test.mjs`.
 *
 * @module @qeggs-dev/dsh-backend-resource/lib/archive
 */

import zlib from 'node:zlib'

/** CRC-32 table for the ZIP central directory. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xEDB88320 ^ (value >>> 1)) >>> 0 : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

/**
 * CRC-32 of one buffer, as an unsigned integer.
 * @param {Buffer} data - bytes to checksum.
 * @returns {number} the checksum.
 */
export function crc32(data) {
  let crc = 0xFFFFFFFF
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

/**
 * One 512-byte ustar header for a regular file.
 * @param {string} name - archive path, at most 100 bytes.
 * @param {number} size - byte length.
 * @param {number} mtimeSeconds - modification time in seconds.
 * @returns {Buffer} the header block.
 */
export function ustarHeader(name, size, mtimeSeconds) {
  const header = Buffer.alloc(512)
  const octal = (value, width) => `${value.toString(8).padStart(width - 1, '0')}\0`
  header.write(name.slice(0, 100), 0, 'utf8')
  header.write(octal(0o644, 8), 100, 'utf8')
  header.write(octal(0, 8), 108, 'utf8')
  header.write(octal(0, 8), 116, 'utf8')
  header.write(octal(size, 12), 124, 'utf8')
  header.write(octal(mtimeSeconds, 12), 136, 'utf8')
  header.write('        ', 148, 'utf8') // checksum placeholder: eight spaces
  header.write('0', 156, 'utf8')
  header.write('ustar\0', 257, 'utf8')
  header.write('00', 263, 'utf8')
  header.write('root', 265, 'utf8')
  header.write('root', 297, 'utf8')
  header.write(octal(0, 8), 329, 'utf8')
  header.write(octal(0, 8), 337, 'utf8')

  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8')
  return header
}

/**
 * Build an uncompressed ustar archive.
 * @param {Array<{ path: string, data: Buffer | string }>} files - entries in order.
 * @returns {Buffer} the tar bytes.
 */
export function buildTar(files) {
  const chunks = []
  const mtime = Math.floor(Date.now() / 1000)
  for (const file of files) {
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data)
    chunks.push(ustarHeader(file.path, data.byteLength, mtime), data)
    const remainder = data.byteLength % 512
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder))
  }
  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

/**
 * Build a gzip-compressed ustar archive, the shape `install_bundle` accepts.
 * @param {Array<{ path: string, data: Buffer | string }>} files - entries in order.
 * @returns {Buffer} the `.tgz` bytes.
 */
export function buildTgz(files) {
  return zlib.gzipSync(buildTar(files), { level: 9 })
}

/**
 * Build a stored (uncompressed) ZIP archive with UTF-8 names.
 * @param {Array<{ path: string, data: Buffer | string }>} files - entries in order.
 * @param {Date} [now] - modification timestamp for every entry.
 * @returns {Buffer} the zip bytes.
 */
export function buildZip(files, now = new Date()) {
  const { time, date } = dosDateTime(now)
  const local = []
  const central = []
  let offset = 0

  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8')
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data)
    const checksum = crc32(data)

    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034B50, 0)
    header.writeUInt16LE(20, 4) // version needed
    header.writeUInt16LE(0x0800, 6) // UTF-8 names
    header.writeUInt16LE(0, 8) // stored
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(date, 12)
    header.writeUInt32LE(checksum, 14)
    header.writeUInt32LE(data.byteLength, 18)
    header.writeUInt32LE(data.byteLength, 22)
    header.writeUInt16LE(name.byteLength, 26)
    header.writeUInt16LE(0, 28)
    local.push(header, name, data)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014B50, 0)
    entry.writeUInt16LE(20, 4) // version made by
    entry.writeUInt16LE(20, 6) // version needed
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(0, 10) // stored
    entry.writeUInt16LE(time, 12)
    entry.writeUInt16LE(date, 14)
    entry.writeUInt32LE(checksum, 16)
    entry.writeUInt32LE(data.byteLength, 20)
    entry.writeUInt32LE(data.byteLength, 24)
    entry.writeUInt16LE(name.byteLength, 28)
    entry.writeUInt16LE(0, 30) // extra length
    entry.writeUInt16LE(0, 32) // comment length
    entry.writeUInt16LE(0, 34) // disk
    entry.writeUInt16LE(0, 36) // internal attrs
    entry.writeUInt32LE(0, 38) // external attrs
    entry.writeUInt32LE(offset, 42)
    central.push(entry, name)

    offset += header.byteLength + name.byteLength + data.byteLength
  }

  const centralSize = central.reduce((sum, part) => sum + part.byteLength, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054B50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...local, ...central, end])
}

/**
 * MS-DOS date and time fields for one instant.
 * @param {Date} now - the instant.
 * @returns {{ time: number, date: number }} packed DOS fields.
 */
function dosDateTime(now) {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
  return { time, date }
}
