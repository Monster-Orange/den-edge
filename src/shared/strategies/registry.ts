import * as fs from "fs";
import * as path from "path";

export interface DetectResult {
  available: boolean;
  reason?: string;
}

export interface StrategyEntry<K extends string = string, C = unknown> {
  id: string;
  kind: K;
  detect(env?: NodeJS.ProcessEnv): DetectResult;
  capabilities: C;
}

const registries = new Map<string, Map<string, StrategyEntry>>();

export function registerStrategy<K extends string, C>(
  entry: StrategyEntry<K, C>,
): void {
  let byId = registries.get(entry.kind);
  if (!byId) {
    byId = new Map();
    registries.set(entry.kind, byId);
  }
  byId.set(entry.id, entry as StrategyEntry);
}

export function unregisterStrategy(kind: string, id: string): void {
  registries.get(kind)?.delete(id);
}

export function getStrategy<K extends string, C>(
  kind: K,
  id: string,
): StrategyEntry<K, C> | undefined {
  return registries.get(kind)?.get(id) as StrategyEntry<K, C> | undefined;
}

export function strategyKinds(): string[] {
  return [...registries.keys()];
}

export function strategyIds(kind: string): string[] {
  return [...(registries.get(kind)?.keys() ?? [])];
}

export function onPath(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
      : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        fs.accessSync(path.join(dir, bin + ext), fs.constants.X_OK);
        if (fs.statSync(path.join(dir, bin + ext)).isFile()) return true;
      } catch {
        /* empty */
      }
    }
  }
  return false;
}
