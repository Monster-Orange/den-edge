import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { EdgeError } from "../api/errors.js";
import type { Route } from "../api/types.js";
import { EDGE_ACCESS_DIR } from "../edge/render.js";
import { parseEdgeInspect } from "../edge/spec.js";
import { openRegistry } from "../registry/registry.js";
import type { Exec } from "../server/exec-type.js";
import { writeFileAtomic } from "../shared/atomic-write.js";

export type AdoptCode =
  | "not_an_edge_folder"
  | "not_running"
  | "den_too_old"
  | "bad_file"
  | "already_adopted"
  | "not_adopted"
  | "name_taken"
  | "unsupported_setting"
  | "server_running";

export class AdoptError extends Error {
  constructor(
    readonly code: AdoptCode,
    readonly detail: string[] = [],
  ) {
    super(
      `${code}${detail.length ? `: ${detail.join(", ")}` : ""}` +
        (detail.includes("access_log")
          ? " (the server does not support access_log yet, see https://github.com/Monster-Orange/den-edge/issues/7; nothing was changed)"
          : ""),
    );
  }
}

export interface AdoptInput {
  folder: string;
  stateDir: string;
  settingsFile: string;
  exec: Exec;
}

export interface AdoptResult {
  container: string;
  claims: number;
}

export const MARKER_FILE = "den-edge-adopted.json";
export const POINTER_FILE = "adopted.json";
const BACKUP_DIR = "adopt-backup";
const HEADER = "# den-claim: ";
const HOST_ONLY = new Set(["host.docker.internal", "localhost", "127.0.0.1"]);

interface Owner {
  id: string;
  networks?: string[];
  edgeMarker?: number;
}

interface StackSet {
  owner: string;
  set: string;
  routes: Route[];
}

const bad = (file: string): never => {
  throw new AdoptError("bad_file", [file]);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return bad(file);
  }
}

function owner(v: unknown, file: string): Owner {
  if (!isObject(v) || typeof v.id !== "string" || !v.id) return bad(file);
  const networks = Array.isArray(v.networks) ? v.networks.filter((n): n is string => typeof n === "string") : undefined;
  return { id: v.id, ...(networks ? { networks } : {}), ...(v.edgeMarker === undefined ? {} : { edgeMarker: Number(v.edgeMarker) }) };
}

function containerName(folder: string): string {
  const file = path.join(folder, "compose.yml");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    throw new AdoptError("not_an_edge_folder", [folder]);
  }
  let parsed: unknown;
  try {
    parsed = yaml.parse(text);
  } catch {
    return bad(file);
  }
  const services = isObject(parsed) && isObject(parsed.services) ? parsed.services : {};
  const edge = isObject(services.edge) ? services.edge : {};
  return typeof edge.container_name === "string" && edge.container_name ? edge.container_name : bad(file);
}

function routesOf(text: string, file: string, own: Owner, edgeNetwork: string): Route[] {
  let parsed: unknown;
  try {
    parsed = yaml.parse(text);
  } catch {
    return bad(file);
  }
  const http = isObject(parsed) && isObject(parsed.http) ? parsed.http : {};
  const routers = isObject(http.routers) ? http.routers : {};
  const services = isObject(http.services) ? http.services : {};
  const routes: Route[] = [];
  for (const router of Object.values(routers)) {
    if (!isObject(router) || typeof router.rule !== "string" || typeof router.service !== "string") return bad(file);
    const service = services[router.service];
    const balancer = isObject(service) && isObject(service.loadBalancer) ? service.loadBalancer : {};
    const servers = Array.isArray(balancer.servers) ? balancer.servers : [];
    const first: unknown = servers[0];
    if (!isObject(first) || typeof first.url !== "string") return bad(file);
    let url: URL;
    try {
      url = new URL(first.url as string);
    } catch {
      return bad(file);
    }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const to: Route["to"] = HOST_ONLY.has(url.hostname)
      ? { port }
      : { container: url.hostname, port, network: own.networks?.[0] ?? edgeNetwork };
    for (const [, host] of router.rule.matchAll(/Host\(`([^`]+)`\)/g)) routes.push({ host: host!, to });
  }
  if (!routes.length) return bad(file);
  return routes;
}

function readStacks(folder: string, edgeNetwork: string): { sets: StackSet[]; owners: Owner[] } {
  const owners: Owner[] = [];
  const claimed = new Map<string, Owner>();
  const claimsDir = path.join(folder, "claims");
  for (const name of fs.existsSync(claimsDir) ? fs.readdirSync(claimsDir).sort() : []) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(claimsDir, name);
    const found = owner(readJson(file), file);
    claimed.set(name.slice(0, -".json".length), found);
    owners.push(found);
  }
  const dynamic = path.join(folder, "dynamic");
  const sets: StackSet[] = [];
  for (const name of fs.existsSync(dynamic) ? fs.readdirSync(dynamic).sort() : []) {
    const match = /^stack-(.+)\.ya?ml$/.exec(name);
    if (!match) continue;
    const file = path.join(dynamic, name);
    const text = fs.readFileSync(file, "utf-8");
    let head: Owner | undefined;
    if (text.startsWith(HEADER)) {
      try {
        head = owner(JSON.parse(text.split("\n", 1)[0]!.slice(HEADER.length)), file);
      } catch (e) {
        if (e instanceof AdoptError) throw e;
        return bad(file);
      }
      owners.push(head);
    }
    const stack = match[1]!;
    const own = head ?? claimed.get(stack) ?? bad(file);
    sets.push({ owner: own.id, set: stack, routes: routesOf(text, file, own, edgeNetwork) });
  }
  return { sets, owners };
}

function assertDensKnowMarker(owners: Owner[]): void {
  const old = [...new Set(owners.filter((o) => o.edgeMarker !== 1).map((o) => o.id))];
  if (old.length) throw new AdoptError("den_too_old", old);
}

function settingsText(exec: Exec, name: string): string {
  const docker = (args: string[]) => {
    try {
      return exec("docker", args, { timeout: 30_000 });
    } catch {
      return { code: 1, out: "", err: "" };
    }
  };
  const result = docker(["inspect", "--type", "container", name]);
  const running = result.code === 0 ? parseEdgeInspect(result.out) : null;
  if (!running?.running) throw new AdoptError("not_running", [name]);
  const { spec } = running;
  const unsupported: string[] = [];
  if (EDGE_ACCESS_DIR in spec.mounts || spec.command.some((a) => a.startsWith("--accesslog"))) unsupported.push("access_log");
  const numeric = (v: string | undefined): number | undefined => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);
  const http = numeric(spec.ports["80"]);
  const https = numeric(spec.ports["443"]);
  const publish = Object.keys(spec.ports).length > 0;
  if (publish && (http === undefined || (spec.ports["443"] !== undefined && https === undefined))) unsupported.push("publish_addresses");
  if (unsupported.length) throw new AdoptError("unsupported_setting", unsupported);
  const networks = spec.networks.filter((n) => n !== name);
  return yaml.stringify({
    publish,
    ports: { http: http ?? 80, https: https ?? 443 },
    image: spec.image,
    ...(networks.length ? { networks } : {}),
  });
}

async function importAll(stateDir: string, sets: StackSet[]): Promise<void> {
  const registryFile = path.join(stateDir, "registry.json");
  const before = fs.existsSync(registryFile) ? fs.readFileSync(registryFile) : null;
  const registry = openRegistry({ stateDir, inUse: async () => false });
  try {
    for (const s of sets) await registry.importSet(s.owner, s.set, s.routes);
  } catch (e) {
    if (before) fs.writeFileSync(registryFile, before);
    else fs.rmSync(registryFile, { force: true });
    if (e instanceof EdgeError && e.code === "name_taken") throw new AdoptError("name_taken", [e.host ?? ""]);
    throw e;
  }
}

const pointerFile = (stateDir: string): string => path.join(stateDir, POINTER_FILE);

export async function adopt(input: AdoptInput): Promise<AdoptResult> {
  const { folder, stateDir, settingsFile, exec } = input;
  const container = containerName(folder);
  if (fs.existsSync(path.join(folder, MARKER_FILE))) throw new AdoptError("already_adopted", [folder]);
  const { sets, owners } = readStacks(folder, container);
  assertDensKnowMarker(owners);
  const settings = settingsText(exec, container);

  const backup = path.join(folder, BACKUP_DIR);
  const registryFile = path.join(folder, "registry.json");
  const kept = { settings: fs.existsSync(settingsFile), registry: fs.existsSync(registryFile) };
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  if (kept.settings) fs.copyFileSync(settingsFile, path.join(backup, "config.yml"));
  if (kept.registry) fs.copyFileSync(registryFile, path.join(backup, "registry.json"));
  try {
    await importAll(folder, sets);
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    writeFileAtomic(settingsFile, settings, { mode: 0o600 });
    writeFileAtomic(
      path.join(folder, MARKER_FILE),
      JSON.stringify({ api: 1, container, settingsFile, ...kept }, null, 2),
    );
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(pointerFile(stateDir), JSON.stringify({ root: folder }), { mode: 0o600 });
  } catch (e) {
    restore(folder, settingsFile, kept);
    fs.rmSync(path.join(folder, MARKER_FILE), { force: true });
    fs.rmSync(pointerFile(stateDir), { force: true });
    throw e;
  }
  return { container, claims: sets.reduce((n, s) => n + s.routes.length, 0) };
}

function restore(folder: string, settingsFile: string, kept: { settings: boolean; registry: boolean }): void {
  const backup = path.join(folder, BACKUP_DIR);
  const registryFile = path.join(folder, "registry.json");
  if (kept.settings) fs.copyFileSync(path.join(backup, "config.yml"), settingsFile);
  else fs.rmSync(settingsFile, { force: true });
  if (kept.registry) fs.copyFileSync(path.join(backup, "registry.json"), registryFile);
  else fs.rmSync(registryFile, { force: true });
  fs.rmSync(backup, { recursive: true, force: true });
}

export async function undoAdopt(input: Pick<AdoptInput, "stateDir" | "settingsFile">): Promise<void> {
  const pointer = readJson(pointerFile(input.stateDir));
  const root = isObject(pointer) && typeof pointer.root === "string" ? pointer.root : undefined;
  const marker = root ? readJson(path.join(root, MARKER_FILE)) : undefined;
  if (!root || !isObject(marker)) throw new AdoptError("not_adopted", [input.stateDir]);
  const kept = { settings: marker.settings === true, registry: marker.registry === true };
  restore(root, input.settingsFile, kept);
  fs.rmSync(path.join(root, MARKER_FILE), { force: true });
  fs.rmSync(pointerFile(input.stateDir), { force: true });
}

export async function importEdge(input: AdoptInput): Promise<AdoptResult> {
  const { folder, stateDir } = input;
  const pointer = readJson(pointerFile(stateDir));
  const root = isObject(pointer) && typeof pointer.root === "string" ? pointer.root : undefined;
  if (!root) throw new AdoptError("not_adopted", [stateDir]);
  const container = containerName(folder);
  const { sets, owners } = readStacks(folder, container);
  assertDensKnowMarker(owners);
  await importAll(root, sets);
  return { container, claims: sets.reduce((n, s) => n + s.routes.length, 0) };
}

export function adoptedOrg(stateDir: string): string | undefined {
  return stateDir ? undefined : undefined;
}
