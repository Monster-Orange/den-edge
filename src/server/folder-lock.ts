import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";

export const FOLDER_LOCK = "live-sync.lock";
const STALE_MS = 60_000;
const WAIT_MS = 30_000;
const PAUSE_MS = 50;
const TOUCH_MS = 5_000;

export class FolderBusy extends Error {
  constructor(readonly file: string) {
    super(`edge_busy: ${file}`);
  }
}

interface Holder {
  pid: number;
  token: string;
}

function holder(file: string): Holder | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<Holder>;
    return typeof v.pid === "number" && typeof v.token === "string" ? (v as Holder) : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquire(file: string, token: string, waitMs: number): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token }), { flag: "wx" });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const other = holder(file);
    let age = 0;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if ((other && !alive(other.pid)) || age > STALE_MS) {
      if (holder(file)?.token === other?.token) {
        const gone = `${file}.stale.${token}`;
        try {
          fs.renameSync(file, gone);
          fs.rmSync(gone, { force: true });
        } catch {
          continue;
        }
      }
      continue;
    }
    if (Date.now() > until) throw new FolderBusy(file);
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}

export async function withFolderLock<T>(
  folder: string,
  work: (touch: () => void) => T | Promise<T>,
  waitMs = WAIT_MS,
): Promise<T> {
  const file = path.join(folder, FOLDER_LOCK);
  const token = randomBytes(8).toString("hex");
  await acquire(file, token, waitMs);
  const touch = (): void => {
    try {
      if (holder(file)?.token === token) fs.utimesSync(file, new Date(), new Date());
    } catch {
      return;
    }
  };
  const timer = setInterval(touch, TOUCH_MS);
  try {
    return await work(touch);
  } finally {
    clearInterval(timer);
    if (holder(file)?.token === token) fs.rmSync(file, { force: true });
  }
}
