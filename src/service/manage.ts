import * as fs from "fs";
import * as path from "path";
import { EdgeError } from "../api/errors.js";
import type { Exec } from "../server/exec-type.js";
import { proxyDown } from "../server/proxy.js";
import { writeFileAtomic } from "../shared/atomic-write.js";
import { compareVersions, LAUNCHD_LABEL, launchdPlist, SYSTEMD_UNIT, systemdUnit } from "./units.js";

export interface ServiceDeps {
  platform: NodeJS.Platform;
  home: string;
  label?: string;
  uid: number;
  node: string;
  path: string;
  packageDir: string;
  yamlDir: string;
  version: string;
  exec: Exec;
  running: () => Promise<string | null>;
  shutdown: () => Promise<void>;
  waitMs?: number;
}

export interface UpResult {
  outcome: "started" | "running" | "kept";
  version: string;
}

const stateDirOf = (deps: ServiceDeps): string => path.join(deps.home, ".local", "share", "den-edge");

function proxyDirOf(deps: ServiceDeps): string {
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(stateDirOf(deps), "adopted.json"), "utf-8")) as { root?: unknown };
    return typeof pointer.root === "string" && path.isAbsolute(pointer.root) ? pointer.root : stateDirOf(deps);
  } catch {
    return stateDirOf(deps);
  }
}

const labelOf = (deps: ServiceDeps): string => deps.label ?? LAUNCHD_LABEL;

const unitFile = (deps: ServiceDeps): string =>
  deps.platform === "darwin"
    ? path.join(deps.home, "Library", "LaunchAgents", `${labelOf(deps)}.plist`)
    : path.join(deps.home, ".config", "systemd", "user", SYSTEMD_UNIT);

function assertPlatform(deps: ServiceDeps): void {
  if (deps.platform !== "darwin" && deps.platform !== "linux")
    throw new EdgeError("internal", { reason: `no service manager for ${deps.platform}` });
}

function install(deps: ServiceDeps): string {
  const dir = path.join(stateDirOf(deps), "versions", deps.version);
  const cli = path.join(dir, "dist", "cli.js");
  if (fs.existsSync(cli)) return cli;
  const staging = `${dir}.${process.pid}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.cpSync(path.join(deps.packageDir, "dist"), path.join(staging, "dist"), { recursive: true });
  fs.cpSync(path.join(deps.packageDir, "package.json"), path.join(staging, "package.json"));
  fs.cpSync(deps.yamlDir, path.join(staging, "node_modules", "yaml"), { recursive: true, dereference: true });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(staging, dir);
  return cli;
}

function unload(deps: ServiceDeps): void {
  if (deps.platform === "darwin") deps.exec("launchctl", ["bootout", `gui/${deps.uid}/${labelOf(deps)}`]);
  else deps.exec("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
}

function load(deps: ServiceDeps, file: string): void {
  const run = (cmd: string, args: string[]) => {
    const r = deps.exec(cmd, args);
    if (r.code !== 0) throw new EdgeError("internal", { reason: `${cmd} ${args.join(" ")}: ${r.err}` });
  };
  if (deps.platform === "darwin") run("launchctl", ["bootstrap", `gui/${deps.uid}`, file]);
  else {
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", SYSTEMD_UNIT]);
    run("systemctl", ["--user", "restart", SYSTEMD_UNIT]);
  }
}

export async function up(deps: ServiceDeps): Promise<UpResult> {
  assertPlatform(deps);
  const before = await deps.running();
  if (before !== null) {
    const order = compareVersions(before, deps.version);
    if (order > 0) return { outcome: "kept", version: before };
    if (order === 0) return { outcome: "running", version: before };
  }
  const cli = install(deps);
  const log = path.join(stateDirOf(deps), "server.log");
  const options = { node: deps.node, cli, path: deps.path, log, home: deps.home, label: labelOf(deps) };
  const file = unitFile(deps);
  unload(deps);
  if (before !== null && (await deps.running()) !== null) await deps.shutdown();
  writeFileAtomic(file, deps.platform === "darwin" ? launchdPlist(options) : systemdUnit(options), {
    mode: 0o644,
  });
  load(deps, file);
  const until = Date.now() + (deps.waitMs ?? 30_000);
  while ((await deps.running()) !== deps.version) {
    if (Date.now() > until) throw new EdgeError("internal", { reason: `no answer from the server, see ${log}` });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { outcome: "started", version: deps.version };
}

export async function down(deps: ServiceDeps): Promise<void> {
  assertPlatform(deps);
  unload(deps);
  if ((await deps.running()) !== null) await deps.shutdown();
  fs.rmSync(unitFile(deps), { force: true });
  proxyDown(proxyDirOf(deps), deps.exec);
}
