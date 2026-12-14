import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface AtomicWriteOptions {
  mode?: number;
  exclusive?: boolean;
}

export function atomicTempPath(file: string): string {
  return `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
}

export function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mode = opts.mode ?? existingMode(file);
  const tmp = atomicTempPath(file);
  try {
    fs.writeFileSync(tmp, data, {
      flag: "wx",
      flush: true,
      ...(mode === undefined ? {} : { mode }),
    });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    if (opts.exclusive) {
      fs.linkSync(tmp, file);
      fs.rmSync(tmp, { force: true });
    } else fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function existingMode(file: string): number | undefined {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? st.mode & 0o7777 : undefined;
  } catch {
    return undefined;
  }
}
