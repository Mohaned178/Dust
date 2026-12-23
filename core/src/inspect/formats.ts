// Reads what file formats say about themselves. Every reader takes bytes that may be cut short or damaged, and returns
// null instead of guessing.

/** Microseconds between 1601, where Windows and web engines start counting, and 1970. */
const EPOCH_GAP_MS = 11_644_473_600_000;

const plausible = (ms: number): number | null => (ms > Date.UTC(1995, 0) && ms < Date.UTC(2100, 0) ? ms : null);

function fileTime(ticks: bigint): number | null {
  return plausible(Number(ticks / 10_000n) - EPOCH_GAP_MS);
}

export interface BlockCacheHeader {
  version: string;
  entries: number;
  createdMs: number | null;
}

/** The first 48 bytes of the "index" file of a Chromium block cache. */
export function readBlockCacheHeader(data: Buffer): BlockCacheHeader | null {
  if (data.length < 48 || data.readUInt32LE(0) !== 0xc103cac3) return null;
  const version = data.readUInt32LE(4);
  const entries = data.readInt32LE(8);
  if (entries < 0) return null;
  return {
    version: `${version >>> 16}.${version & 0xffff}`,
    entries,
    createdMs: plausible(Number(data.readBigUInt64LE(40) / 1000n) - EPOCH_GAP_MS),
  };
}

/** Where the saved answer starts in one file of a Chromium entry cache, after the header and the address. */
export function entryBodyOffset(data: Buffer): number | null {
  if (data.length < 24 || data.toString('hex', 0, 8) !== '305c72a71b6dfbfc') return null;
  const length = data.readUInt32LE(12);
  return length > 0 && length < 65_536 ? 24 + length : null;
}

export interface CrashFacts {
  /** The program that crashed, from the list of modules in the file. */
  program: string | null;
  atMs: number | null;
  /** Windows' code for what went wrong, like 0xC0000005. */
  code: string | null;
}

export type ReadAt = (offset: number, length: number) => Buffer | null;

const hex32 = (value: number): string => `0x${(value >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;

/** A minidump: a header, then a table of streams. Stream 4 lists the modules, stream 6 holds the exception. */
export function readMinidump(read: ReadAt): CrashFacts | null {
  const header = read(0, 32);
  if (header === null || header.length < 32 || header.toString('latin1', 0, 4) !== 'MDMP') return null;
  const facts: CrashFacts = { program: null, atMs: plausible(header.readUInt32LE(20) * 1000), code: null };
  const count = Math.min(header.readUInt32LE(8), 64);
  const table = read(header.readUInt32LE(12), count * 12);
  if (table === null) return facts;
  for (let at = 0; at + 12 <= table.length; at += 12) {
    const type = table.readUInt32LE(at);
    const offset = table.readUInt32LE(at + 8);
    if (type === 6) {
      const exception = read(offset, 12);
      if (exception !== null && exception.length === 12) facts.code = hex32(exception.readUInt32LE(8));
    } else if (type === 4) {
      // The first module is the program itself.
      const first = read(offset, 4 + 108);
      if (first === null || first.length < 28 || first.readUInt32LE(0) === 0) continue;
      const nameAt = first.readUInt32LE(4 + 20);
      const length = read(nameAt, 4);
      if (length === null || length.length < 4) continue;
      const name = read(nameAt + 4, Math.min(length.readUInt32LE(0), 1024))?.toString('utf16le') ?? '';
      facts.program = name.split(/[\\/]/).pop() || null;
    }
  }
  return facts;
}

/** A dump of all of Windows. Its header has the stop code, and the time in the 64-bit layout. */
export function readSystemDump(data: Buffer): CrashFacts | null {
  if (data.length < 0x40 || data.toString('latin1', 0, 8) !== 'PAGEDU64') return null;
  return {
    program: null,
    atMs: data.length >= 0xfb0 ? fileTime(data.readBigUInt64LE(0xfa8)) : null,
    code: hex32(data.readUInt32LE(0x38)),
  };
}

export interface ReportFacts {
  program: string | null;
  event: string | null;
  atMs: number | null;
}

/** A Report.wer file: "Name=value" lines, saved as UTF-16. */
export function readErrorReport(data: Buffer): ReportFacts | null {
  const text = data[0] === 0xff && data[1] === 0xfe ? data.toString('utf16le', 2) : data.toString('utf8');
  const value = (name: string): string | null =>
    new RegExp(`^${name}=(.+)$`, 'm').exec(text)?.[1]?.replace(/\r$/, '').trim() || null;
  const event = value('EventType');
  if (event === null) return null;
  const ticks = value('EventTime');
  return {
    program: value('AppPath')?.split('\\').pop() ?? value('AppName'),
    event: value('FriendlyEventName') ?? event,
    atMs: ticks !== null && /^\d{1,19}$/.test(ticks) ? fileTime(BigInt(ticks)) : null,
  };
}

export interface DeletedFacts {
  name: string;
  /** The folder it was deleted from. */
  from: string;
  bytes: number;
  deletedMs: number | null;
}

/** A "$I" file of the Recycle Bin: what was deleted, from where and when. */
export function readDeletedRecord(data: Buffer): DeletedFacts | null {
  if (data.length < 26) return null;
  const version = data.readBigUInt64LE(0);
  if (version !== 1n && version !== 2n) return null;
  const start = version === 2n ? 28 : 24;
  const path = data.toString('utf16le', start).split('\0')[0]!;
  const slash = path.lastIndexOf('\\');
  if (slash < 0) return null;
  return {
    name: path.slice(slash + 1),
    from: path.slice(0, slash).replace(/^([a-z]:)$/i, '$1\\'),
    bytes: Number(data.readBigUInt64LE(8)),
    deletedMs: fileTime(data.readBigUInt64LE(16)),
  };
}

export const CONTENT_KINDS = ['images', 'video', 'audio', 'fonts', 'packed', 'programs', 'text', 'other'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

/** What a file is, from its first bytes. */
export function contentKind(data: Buffer): ContentKind {
  const text = data.toString('latin1', 0, 16);
  /* eslint-disable no-control-regex -- these are the exact first bytes of each format */
  if (/^(\xff\xd8\xff|\x89PNG|GIF8|BM....\0\0\0\0|\0\0\x01\0)/s.test(text)) return 'images';
  if (/^RIFF....WEBP/s.test(text) || /^....ftyp(avif|avis|heic|mif1)/s.test(text)) return 'images';
  if (/^....(ftyp|styp|moof|moov|sidx)/s.test(text) || text.startsWith('\x1aE\xdf\xa3')) return 'video';
  if (/^(OggS|fLaC|ID3|\xff[\xfb\xf3\xf2\xf1\xf9]|RIFF....WAVE)/s.test(text)) return 'audio';
  if (/^(wOFF|wOF2|OTTO|\0\x01\0\0\0)/.test(text)) return 'fonts';
  if (/^(PK\x03\x04|\x1f\x8b|7z\xbc\xaf|\xfd7zXZ|\x28\xb5\x2f\xfd|BZh|MSCF)/.test(text)) return 'packed';
  if (/^(MZ|\0asm)/.test(text)) return 'programs';
  /* eslint-enable no-control-regex */
  if (data.length > 0 && data.every((byte) => (byte >= 32 && byte < 127) || byte === 9 || byte === 10 || byte === 13)) {
    return 'text';
  }
  return 'other';
}
