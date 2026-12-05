import { promisify } from 'node:util';
import zlib from 'node:zlib';

// A small ZIP writer: no dependency, one file in memory at a time, sizes known before each header so no data
// descriptors are needed. It writes plain ZIP (not ZIP64), so callers keep an archive under 4 GB and 65,535 files.
const deflate = promisify(zlib.deflateRaw);

const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** MS-DOS date and time in local time, in the two-second steps the format has; nothing earlier than 1980. */
export function dosDateTime(when: Date): { date: number; time: number } {
  if (when.getFullYear() < 1980) return { date: (1 << 5) | 1, time: 0 };
  return {
    date: ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
    time: (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1),
  };
}

// Already compressed, so deflating them only costs time.
const STORED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'zip', 'gz', 'tgz', 'jar', 'war', '7z', 'rar', 'woff', 'woff2', 'mp3', 'mp4', 'mov', 'pdf']);
const UTF8_NAMES = 0x0800;
const VERSION = 20;

interface Recorded {
  name: Buffer;
  crc: number;
  size: number;
  packed: number;
  method: number;
  date: number;
  time: number;
  offset: number;
}

/** Writes entries one by one to `write`, which may return a promise so a slow reader holds the writer back. */
export class ZipWriter {
  private readonly recorded: Recorded[] = [];
  private offset = 0;
  /** Bytes of file content added so far, before compression. */
  uncompressed = 0;

  constructor(private readonly write: (chunk: Buffer) => void | Promise<void>) {}

  get entries(): number {
    return this.recorded.length;
  }

  private async emit(chunk: Buffer): Promise<void> {
    this.offset += chunk.length;
    await this.write(chunk);
  }

  async add(name: string, data: Buffer, mtime: Date): Promise<void> {
    const nameBytes = Buffer.from(name, 'utf-8');
    const stored = STORED_EXTENSIONS.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
    let body = data;
    let method = 0;
    if (!stored && data.length > 0) {
      const packed = await deflate(data);
      if (packed.length < data.length) {
        body = packed;
        method = 8;
      }
    }
    const { date, time } = dosDateTime(mtime);
    const entry: Recorded = { name: nameBytes, crc: crc32(data), size: data.length, packed: body.length, method, date, time, offset: this.offset };
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(UTF8_NAMES, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.packed, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    await this.emit(Buffer.concat([header, nameBytes]));
    if (body.length > 0) await this.emit(body);
    this.recorded.push(entry);
    this.uncompressed += data.length;
  }

  /** Writes the directory that lets a reader find the entries; nothing may be added afterwards. */
  async finish(): Promise<void> {
    const start = this.offset;
    for (const e of this.recorded) {
      const record = Buffer.alloc(46);
      record.writeUInt32LE(0x02014b50, 0);
      record.writeUInt16LE(VERSION, 4);
      record.writeUInt16LE(VERSION, 6);
      record.writeUInt16LE(UTF8_NAMES, 8);
      record.writeUInt16LE(e.method, 10);
      record.writeUInt16LE(e.time, 12);
      record.writeUInt16LE(e.date, 14);
      record.writeUInt32LE(e.crc, 16);
      record.writeUInt32LE(e.packed, 20);
      record.writeUInt32LE(e.size, 24);
      record.writeUInt16LE(e.name.length, 28);
      record.writeUInt32LE(e.offset, 42);
      await this.emit(Buffer.concat([record, e.name]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.recorded.length, 8);
    end.writeUInt16LE(this.recorded.length, 10);
    end.writeUInt32LE(this.offset - start, 12);
    end.writeUInt32LE(start, 16);
    await this.emit(end);
  }
}
