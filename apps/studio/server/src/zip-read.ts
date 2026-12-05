import zlib from 'node:zlib';
import { HttpError } from './errors.js';

/**
 * A small, defensive ZIP reader for the organization library. It only ever produces names and bytes in memory: nothing is written,
 * run or installed here. Plain ZIP only (no ZIP64, no encryption); symbolic links and unsafe names are refused.
 */
export interface ZipFileEntry {
  /** Path inside the archive, `/` separators, no leading slash, no `.` or `..` part. */
  path: string;
  data: Buffer;
}

export interface ZipReadLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  /** Largest allowed uncompressed size per compressed byte of one entry (a zip bomb guard). */
  maxRatio: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const refuse = (name: string, why: string): never => {
  throw new HttpError(`"${name}" cannot be used: ${why}`, 400);
};

/** Whether the bytes start like a zip, so a renamed file is caught before it is read. */
export const looksLikeZip = (buffer: Buffer): boolean => buffer.length >= 22 && buffer.readUInt32LE(0) === LOCAL;

/** Returns the files of a zip (folders are skipped), or throws a plain-language refusal. */
export function readZip(archiveName: string, buffer: Buffer, limits: ZipReadLimits, skip: (path: string) => boolean = () => false): ZipFileEntry[] {
  if (!looksLikeZip(buffer)) return refuse(archiveName, 'it is not a valid zip file.');
  // The end record sits in the last 64 KB + 22 bytes.
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i--) {
    if (buffer.readUInt32LE(i) === EOCD) { end = i; break; }
  }
  if (end < 0) return refuse(archiveName, 'it is not a valid zip file.');
  const count = buffer.readUInt16LE(end + 10);
  const dirSize = buffer.readUInt32LE(end + 12);
  let pos = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || dirSize === 0xffffffff || pos === 0xffffffff) return refuse(archiveName, 'zip files over 4 GB (ZIP64) are not supported.');
  if (count > limits.maxEntries) return refuse(archiveName, `it holds ${count} entries, and up to ${limits.maxEntries} are accepted. Leave out dependency and build folders, then zip again.`);
  if (pos + dirSize > end) return refuse(archiveName, 'it is damaged.');

  const files: ZipFileEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== CENTRAL) return refuse(archiveName, 'it is damaged.');
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const packed = buffer.readUInt32LE(pos + 20);
    const size = buffer.readUInt32LE(pos + 24);
    const nameLength = buffer.readUInt16LE(pos + 28);
    const extraLength = buffer.readUInt16LE(pos + 30);
    const commentLength = buffer.readUInt16LE(pos + 32);
    const madeBy = buffer.readUInt16LE(pos + 4) >> 8;
    const attributes = buffer.readUInt32LE(pos + 38);
    const offset = buffer.readUInt32LE(pos + 42);
    const rawName = buffer.subarray(pos + 46, pos + 46 + nameLength).toString('utf-8');
    pos += 46 + nameLength + extraLength + commentLength;

    const name = rawName.replace(/\\/g, '/');
    if (name.endsWith('/')) continue; // a folder
    if (flags & 0x1) return refuse(archiveName, `"${rawName}" is encrypted. Zip without a password.`);
    // Unix file type in the high bits of the external attributes (host system 3): a symbolic link is 0o120000.
    if (madeBy === 3 && ((attributes >>> 16) & 0o170000) === 0o120000) return refuse(archiveName, `"${rawName}" is a link, which is never added.`);
    const parts = name.split('/');
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || parts.some((p) => p === '..' || p === '.' || p === '' || [...p].some((c) => c.charCodeAt(0) < 32))) {
      return refuse(archiveName, `"${rawName}" has an unsafe path.`);
    }
    // Entries the operating system adds (macOS resource forks) are not part of the work.
    if (parts[0] === '__MACOSX') continue;
    // Files the caller leaves out (dependency folders, hidden files) are never unpacked.
    if (skip(name)) continue;
    if (seen.has(name.toLowerCase())) return refuse(archiveName, `"${rawName}" appears twice.`);
    seen.add(name.toLowerCase());

    if (size > limits.maxEntryBytes) return refuse(archiveName, `"${rawName}" is larger than ${Math.max(1, Math.round(limits.maxEntryBytes / 1024 / 1024))} MB.`);
    total += size;
    if (total > limits.maxTotalBytes) return refuse(archiveName, `it unpacks to more than ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB.`);
    if (packed > 0 && size / packed > limits.maxRatio) return refuse(archiveName, `"${rawName}" is compressed far more than normal files are, so it was refused.`);

    if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL) return refuse(archiveName, 'it is damaged.');
    const start = offset + 30 + buffer.readUInt16LE(offset + 26) + buffer.readUInt16LE(offset + 28);
    if (start + packed > buffer.length) return refuse(archiveName, 'it is damaged.');
    const body = buffer.subarray(start, start + packed);
    let data: Buffer;
    if (method === 0) data = Buffer.from(body);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, size) });
      } catch {
        return refuse(archiveName, `"${rawName}" could not be unpacked.`);
      }
    } else return refuse(archiveName, `"${rawName}" uses a compression method that is not supported.`);
    if (data.length !== size) return refuse(archiveName, `"${rawName}" is damaged.`);
    files.push({ path: name, data });
  }
  return files;
}
