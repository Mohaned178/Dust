import koffi from 'koffi';

// Which program files are running. Windows tells the path of any process by its number, also of those this account may
// not open, so no process is left out for lack of rights.

const PROCESS_IMAGE_NAME = 88;
/** No process has this number (any more): it ended, or it is the idle process. */
const STATUS_INVALID_CID = 0xc000000b;
const MAX_PROCESSES = 16_384;
const NAME_BYTES = 0xfffe;

interface PathsApi {
  enumerate: (ids: Buffer, size: number, needed: number[]) => boolean;
  query: (cls: number, info: Buffer, length: number, needed: null) => number;
  /** Where Windows writes the name, and its address. */
  name: unknown;
  address: bigint;
}

let cachedApi: PathsApi | null = null;

function loadApi(): PathsApi {
  if (cachedApi) return cachedApi;
  const name: unknown = koffi.alloc('uint8', NAME_BYTES);
  cachedApi = {
    enumerate: koffi
      .load('kernel32.dll')
      .func(
        'bool __stdcall K32EnumProcesses(_Out_ void *lpidProcess, uint32 cb, _Out_ uint32 *lpcbNeeded)',
      ) as PathsApi['enumerate'],
    query: koffi
      .load('ntdll.dll')
      .func(
        'int32 __stdcall NtQuerySystemInformation(int cls, _Inout_ void *info, uint32 length, void *returned)',
      ) as PathsApi['query'],
    name,
    address: koffi.address(name as never),
  };
  return cachedApi;
}

export interface ProcessPaths {
  /** As Windows names them inside: \Device\HarddiskVolume3\... */
  paths: string[];
  /** False when a process could not be asked about. */
  complete: boolean;
}

export function listProcessPaths(): ProcessPaths {
  if (process.platform !== 'win32') return { paths: [], complete: false };
  try {
    const api = loadApi();
    const ids = Buffer.alloc(MAX_PROCESSES * 4);
    const needed = [0];
    if (!api.enumerate(ids, ids.length, needed) || needed[0]! >= ids.length) return { paths: [], complete: false };
    const paths: string[] = [];
    let complete = true;
    for (let at = 0; at < needed[0]!; at += 4) {
      // SYSTEM_PROCESS_ID_INFORMATION: the number, then a UNICODE_STRING that Windows fills.
      const info = Buffer.alloc(24);
      info.writeBigUInt64LE(BigInt(ids.readUInt32LE(at)), 0);
      info.writeUInt16LE(NAME_BYTES, 10);
      info.writeBigUInt64LE(api.address, 16);
      const status = api.query(PROCESS_IMAGE_NAME, info, info.length, null) >>> 0;
      if (status === STATUS_INVALID_CID) continue;
      if (status !== 0) {
        complete = false;
        continue;
      }
      // The parts of Windows that are not started from a file have an empty name.
      const length = info.readUInt16LE(8);
      if (length > 0) paths.push(Buffer.from(koffi.decode(api.name, 'uint8', length) as number[]).toString('utf16le'));
    }
    return { paths, complete };
  } catch {
    return { paths: [], complete: false };
  }
}
