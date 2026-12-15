import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EdgeError } from "../api/errors.js";

interface Holder {
  pid: number;
  version: string;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function holder(file: string): Holder | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<Holder>;
    return typeof v.pid === "number" && typeof v.version === "string"
      ? (v as Holder)
      : null;
  } catch {
    return null;
  }
}

function writtenBeforeBoot(file: string): boolean {
  try {
    return fs.statSync(file).mtimeMs < Date.now() - os.uptime() * 1000;
  } catch {
    return false;
  }
}

export function acquireLock(stateDir: string, version: string): () => void {
  const file = path.join(stateDir, "server.lock");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, version }), {
        flag: "wx",
        mode: 0o600,
      });
      return () => {
        if (holder(file)?.pid === process.pid) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const other = holder(file);
    if (other && alive(other.pid) && !writtenBeforeBoot(file))
      throw new EdgeError("already_running", {
        owner: `pid ${other.pid} version ${other.version}`,
      });
    fs.rmSync(file, { force: true });
  }
  throw new EdgeError("already_running");
}
