import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { crc32, dosDateTime, ZipWriter } from '../src/zip.js';
import { testPython } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-zip-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function build(entries: { name: string; data: Buffer; mtime?: Date }[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const zip = new ZipWriter((c) => void chunks.push(c));
  for (const e of entries) await zip.add(e.name, e.data, e.mtime ?? new Date(2024, 4, 17, 13, 45, 30));
  await zip.finish();
  return Buffer.concat(chunks);
}

/** Reads the archive back with Python's own zipfile, the reference reader, and returns what it saw. */
function pythonReads(bytes: Buffer): { test: string | null; entries: { name: string; size: number; method: number; flag: number; date: number[]; hex: string }[] } {
  const file = path.join(dir, 'out.zip');
  fs.writeFileSync(file, bytes);
  const script = [
    'import sys, json, zipfile',
    'z = zipfile.ZipFile(sys.argv[1])',
    'out = {"test": z.testzip(), "entries": [{"name": i.filename, "size": i.file_size, "method": i.compress_type, "flag": i.flag_bits, "date": list(i.date_time), "hex": z.read(i).hex()} for i in z.infolist()]}',
    'print(json.dumps(out))',
  ].join('\n');
  const run = spawnSync(testPython().file, [...testPython().args, '-I', '-c', script, file], { encoding: 'utf-8' });
  if (run.status !== 0) throw new Error(`python failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

describe('crc32', () => {
  it('matches the published check values', () => {
    expect(crc32(Buffer.alloc(0))).toBe(0);
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32(Buffer.from('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
    expect(crc32(Buffer.from('a'))).toBe(0xe8b7be43);
  });
});

describe('dosDateTime', () => {
  it('packs local time to two-second steps and never goes before 1980', () => {
    expect(dosDateTime(new Date(2024, 4, 17, 13, 45, 31))).toEqual({ date: ((2024 - 1980) << 9) | (5 << 5) | 17, time: (13 << 11) | (45 << 5) | 15 });
    expect(dosDateTime(new Date(1970, 0, 1))).toEqual({ date: (1 << 5) | 1, time: 0 });
  });
});

describe('ZipWriter', () => {
  it('writes an archive Python reads back with the same names and bytes', async () => {
    const text = Buffer.from('public class App {}\n'.repeat(200));
    const bytes = await build([{ name: 'loan/backend/App.java', data: text }, { name: 'loan/README.md', data: Buffer.from('# hi\n') }]);
    const read = pythonReads(bytes);
    expect(read.test).toBeNull();
    expect(read.entries.map((e) => e.name)).toEqual(['loan/backend/App.java', 'loan/README.md']);
    expect(Buffer.from(read.entries[0].hex, 'hex').equals(text)).toBe(true);
    expect(Buffer.from(read.entries[1].hex, 'hex').toString()).toBe('# hi\n');
    expect(read.entries[0].date).toEqual([2024, 5, 17, 13, 45, 30]);
  });

  it('keeps utf-8 names intact and flags them', async () => {
    const read = pythonReads(await build([{ name: 'loan/docs/Überblick-流程.md', data: Buffer.from('x') }]));
    expect(read.entries[0].name).toBe('loan/docs/Überblick-流程.md');
    expect(read.entries[0].flag & 0x800).toBe(0x800);
  });

  it('stores an empty file', async () => {
    const read = pythonReads(await build([{ name: 'loan/empty.txt', data: Buffer.alloc(0) }]));
    expect(read.entries[0]).toMatchObject({ size: 0, method: 0, hex: '' });
  });

  it('deflates compressible text and stores what is already compressed or does not shrink', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const read = pythonReads(await build([
      { name: 'a.txt', data: Buffer.from('abc'.repeat(5000)) },
      { name: 'logo.png', data: Buffer.concat([png, Buffer.alloc(2000, 7)]) },
      { name: 'tiny.txt', data: Buffer.from('x') },
    ]));
    expect(read.entries.map((e) => e.method)).toEqual([8, 0, 0]);
    expect(read.entries[1].size).toBe(2008);
  });

  it('writes an empty archive that is still valid', async () => {
    expect(pythonReads(await build([])).entries).toEqual([]);
  });

  it('reports how many bytes and entries it wrote', async () => {
    const zip = new ZipWriter(() => undefined);
    await zip.add('a', Buffer.from('12345'), new Date());
    await zip.add('b', Buffer.from('67'), new Date());
    expect(zip.entries).toBe(2);
    expect(zip.uncompressed).toBe(7);
  });

  it('waits for the sink, so a slow reader slows the writer down', async () => {
    const order: string[] = [];
    const zip = new ZipWriter(async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push('written');
    });
    await zip.add('a', Buffer.from('x'), new Date());
    order.push('added');
    expect(order.at(-1)).toBe('added');
    expect(order.filter((o) => o === 'written').length).toBeGreaterThan(0);
  });
});
