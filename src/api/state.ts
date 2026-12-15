import { randomBytes } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { writeFileAtomic } from "../shared/atomic-write.js";

export const defaultStateDir = (): string =>
  path.join(os.homedir(), ".local", "share", "den-edge");

export const edgeSocket = (env: NodeJS.ProcessEnv = process.env): string =>
  env.DEN_EDGE_SOCKET || path.join(defaultStateDir(), "api.sock");

export const secret = (): string => randomBytes(32).toString("hex");

export function adminToken(stateDir: string): string {
  const file = path.join(stateDir, "admin-token");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try {
      writeFileAtomic(file, secret(), { mode: 0o600, exclusive: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  return fs.readFileSync(file, "utf-8").trim();
}
