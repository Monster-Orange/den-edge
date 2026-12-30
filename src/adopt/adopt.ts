import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { EdgeError } from "../api/errors.js";
import type { Route } from "../api/types.js";
import { parseEdgeArgs, readTimeoutArgs } from "../edge/edge-args.js";
import { edgeCommand, EDGE_ACCESS_DIR, EDGE_LIVE_DIR } from "../edge/render.js";
import { edgeSpecChanges, parseEdgeInspect, renderedEdgeSpec, type RunningEdge } from "../edge/spec.js";
import type { EdgeConfig } from "../edge/types.js";
import { readSettings } from "../server/settings.js";
import { openRegistry } from "../registry/registry.js";
import type { Exec } from "../server/exec-type.js";
import { acquireLock } from "../server/lock.js";
import { FolderBusy, withFolderLock } from "../server/folder-lock.js";
import { projectsOf, stackRuns, type Target } from "./running.js";
import { writeFileAtomic } from "../shared/atomic-write.js";

export type AdoptCode =
  | "not_an_edge_folder"
  | "not_running"
  | "den_too_old"
  | "bad_file"
  | "already_adopted"
  | "not_adopted"
  | "edge_busy"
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
  lockWaitMs?: number;
}

export interface Dropped {
  stack: string;
  owner: string;
  root: string;
}

export interface AdoptResult {
  container: string;
  claims: number;
  dropped: Dropped[];
}

export const MARKER_FILE = "den-edge-adopted.json";
export const POINTER_FILE = "adopted.json";
const BACKUP_DIR = "adopt-backup";
const HEADER = "# den-claim: ";
const HOST_ONLY = new Set(["host.docker.internal", "localhost", "127.0.0.1"]);
const HOST_RULE = /^Host\(`[^`]+`\)(\s*\|\|\s*Host\(`[^`]+`\))*$/;
const EDGE_SUFFIX = "-edge";
const STANDARD_MOUNTS = new Set(["/etc/edge/dynamic", EDGE_LIVE_DIR, "/etc/edge/certs"]);

interface Owner {
  id: string;
  networks?: string[];
  edgeMarker?: number;
  root?: string;
}

interface StackSet {
  owner: string;
  set: string;
  routes: Route[];
}

interface Kept {
  settings: boolean;
  registry: boolean;
  applied: boolean;
  routes: boolean;
  certs: boolean;
  token: boolean;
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

const pointerFile = (stateDir: string): string => path.join(stateDir, POINTER_FILE);

function pointerRoot(stateDir: string): string | undefined {
  const pointer = readJson(pointerFile(stateDir));
  return isObject(pointer) && typeof pointer.root === "string" ? pointer.root : undefined;
}

export function adoptedOrg(stateDir: string): string | undefined {
  const root = pointerRoot(stateDir);
  if (!root) return undefined;
  const file = path.join(root, MARKER_FILE);
  const marker = readJson(file);
  if (!isObject(marker) || typeof marker.org !== "string") throw new AdoptError("not_adopted", [file]);
  return marker.org;
}

async function locked<T>(dir: string, work: () => Promise<T>): Promise<T> {
  let release: () => void;
  try {
    release = acquireLock(dir, "adopt");
  } catch (e) {
    if (e instanceof EdgeError && e.code === "already_running") throw new AdoptError("server_running", [e.owner ?? ""]);
    throw e;
  }
  try {
    return await work();
  } finally {
    release();
  }
}

async function inFolder<T>(folder: string, waitMs: number | undefined, work: (touch: () => void) => Promise<T>): Promise<T> {
  try {
    return await withFolderLock(folder, work, waitMs);
  } catch (e) {
    if (e instanceof FolderBusy) throw new AdoptError("edge_busy", [e.file]);
    throw e;
  }
}

const touching = (exec: Exec, touch: () => void): Exec => (cmd, args, opts) => {
  touch();
  return exec(cmd, args, opts);
};

const markerOf = (folder: string): string => path.join(folder, MARKER_FILE);

function importedFolders(marker: unknown): string[] {
  const list = isObject(marker) && Array.isArray(marker.imported) ? marker.imported : [];
  return list.filter((f): f is string => typeof f === "string");
}

function owner(v: unknown, file: string): Owner {
  if (!isObject(v) || typeof v.id !== "string" || !v.id) return bad(file);
  const networks = Array.isArray(v.networks) ? v.networks.filter((n): n is string => typeof n === "string") : undefined;
  return {
    id: v.id,
    ...(networks ? { networks } : {}),
    ...(v.edgeMarker === undefined ? {} : { edgeMarker: Number(v.edgeMarker) }),
    ...(typeof v.root === "string" && v.root ? { root: v.root } : {}),
  };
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
  const name = edge.container_name;
  return typeof name === "string" && name.length > EDGE_SUFFIX.length && name.endsWith(EDGE_SUFFIX) ? name : bad(file);
}

interface StackContext {
  exec: Exec;
  edgeNetworks: string[];
}

function networkOf(container: string, own: Owner, file: string, ctx: StackContext): string {
  const header = own.networks ?? [];
  if (header.length === 1) return header[0]!;
  let actual: string[] | null = null;
  try {
    const r = ctx.exec("docker", ["inspect", "--type", "container", "-f", "{{json .NetworkSettings.Networks}}", container], {
      timeout: 30_000,
    });
    if (r.code === 0) actual = Object.keys(JSON.parse(r.out) as Record<string, unknown>).sort();
  } catch {
    actual = null;
  }
  const wanted = header.length ? header : ctx.edgeNetworks;
  const pick = wanted.length ? actual?.find((n) => wanted.includes(n)) : actual?.length === 1 ? actual[0] : undefined;
  return pick ?? bad(file);
}

function routesOf(text: string, file: string, own: Owner, ctx: StackContext): Route[] {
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
    if (!HOST_RULE.test(router.rule.trim())) return bad(file);
    const service = services[router.service];
    const balancer = isObject(service) && isObject(service.loadBalancer) ? service.loadBalancer : {};
    const servers: unknown[] = Array.isArray(balancer.servers) ? balancer.servers : [];
    const first = servers[0];
    if (servers.length !== 1 || !isObject(first) || typeof first.url !== "string") return bad(file);
    let url: URL;
    try {
      url = new URL(first.url);
    } catch {
      return bad(file);
    }
    if (url.protocol !== "http:") return bad(file);
    const port = Number(url.port || 80);
    const to: Route["to"] = HOST_ONLY.has(url.hostname)
      ? { port }
      : { container: url.hostname, port, network: networkOf(url.hostname, own, file, ctx) };
    for (const [, host] of router.rule.matchAll(/Host\(`([^`]+)`\)/g)) routes.push({ host: host!, to });
  }
  if (!routes.length) return bad(file);
  return routes;
}

interface Found {
  project: string;
  stack: string;
  file: string;
  text: string;
  head?: Owner;
}

interface Stacks {
  sets: StackSet[];
  owners: Owner[];
  dropped: Dropped[];
  droppedNetworks: string[];
}

function gone(root: string): boolean {
  try {
    fs.statSync(root);
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

function targetsOf(text: string): Target[] | null {
  let parsed: unknown;
  try {
    parsed = yaml.parse(text);
  } catch {
    return null;
  }
  const http = isObject(parsed) && isObject(parsed.http) ? parsed.http : {};
  const targets: Target[] = [];
  for (const service of Object.values(isObject(http.services) ? http.services : {})) {
    const balancer = isObject(service) && isObject(service.loadBalancer) ? service.loadBalancer : {};
    if (!Array.isArray(balancer.servers) || !balancer.servers.length) return null;
    for (const server of balancer.servers as unknown[]) {
      if (!isObject(server) || typeof server.url !== "string") return null;
      let url: URL;
      try {
        url = new URL(server.url);
      } catch {
        return null;
      }
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      targets.push(HOST_ONLY.has(url.hostname) ? { port } : { container: url.hostname });
    }
  }
  return targets;
}

async function deadStacks(claims: Map<string, Owner>, files: Found[], exec: Exec): Promise<Map<string, Dropped>> {
  const roots = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  const owned = [
    ...[...claims].map(([stack, own]) => ({ stack, own })),
    ...files.flatMap((f) => (f.head ? [{ stack: f.stack, own: f.head }] : [])),
  ];
  for (const { own } of owned) {
    if (own.root) roots.set(own.id, (roots.get(own.id) ?? new Set()).add(own.root));
    else unknown.add(own.id);
  }
  const away = [...roots].filter(([id, all]) => !unknown.has(id) && [...all].every(gone)).map(([id]) => id);
  const dead = new Map<string, Dropped>();
  if (!away.length) return dead;
  const projects = projectsOf(exec);
  for (const id of away) {
    const stacks = new Set(owned.filter((o) => o.own.id === id).map((o) => o.stack));
    const found: Dropped[] = [];
    let running = false;
    for (const stack of stacks) {
      const targets = files.filter((f) => f.stack === stack).map((f) => targetsOf(f.text));
      running = targets.includes(null) || (await stackRuns(exec, projects, stack, targets.flatMap((x) => x ?? [])));
      if (running) break;
      found.push({ stack, owner: id, root: [...roots.get(id)!].sort()[0]! });
    }
    if (!running) for (const d of found) dead.set(d.stack, d);
  }
  return dead;
}

function madeFor(stack: string, network: string): boolean {
  if (!network.startsWith(`${stack}-`)) return false;
  const rest = network.slice(stack.length + 1);
  return /^[^_]+_default$/.test(rest) || /^[^_]+--.+$/.test(rest);
}

function networksOfGone(files: Found[], dead: Map<string, Dropped>, ctx: StackContext): string[] {
  const named = [...dead.keys()].flatMap((stack) => ctx.edgeNetworks.filter((n) => madeFor(stack, n)));
  const headed = files.filter((f) => dead.has(f.stack)).flatMap((f) => f.head?.networks ?? []);
  return [...named, ...headed];
}

function namesStack(text: string, stack: string): boolean {
  let parsed: unknown;
  try {
    parsed = yaml.parse(text);
  } catch {
    return false;
  }
  const http = isObject(parsed) && isObject(parsed.http) ? parsed.http : {};
  const routers = Object.entries(isObject(http.routers) ? http.routers : {});
  const prefix = `stack-${stack}-`;
  return (
    routers.length > 0 &&
    routers.every(([name, router]) => {
      if (!name.startsWith(prefix) || !isObject(router) || typeof router.rule !== "string") return false;
      const own = `${name.slice(prefix.length)}.${stack}.`.toLowerCase();
      const hosts = [...router.rule.matchAll(/Host\(`([^`]+)`\)/g)].map((m) => m[1]!.toLowerCase());
      return hosts.length > 0 && hosts.every((h) => h.startsWith(own));
    })
  );
}

function claimOf(claimed: Map<string, Owner>, project: string, text: string): { stack: string; own: Owner } | undefined {
  const found = [...claimed].find(
    ([stack]) => (project === stack || project.startsWith(`${stack}-`)) && namesStack(text, stack),
  );
  return found && { stack: found[0], own: found[1] };
}

async function readStacks(folder: string, ctx: StackContext): Promise<Stacks> {
  const claimed = new Map<string, Owner>();
  const claimsDir = path.join(folder, "claims");
  for (const name of fs.existsSync(claimsDir) ? fs.readdirSync(claimsDir).sort() : []) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(claimsDir, name);
    claimed.set(name.slice(0, -".json".length), owner(readJson(file), file));
  }
  const dynamic = path.join(folder, "dynamic");
  const files: Found[] = [];
  for (const name of fs.existsSync(dynamic) ? fs.readdirSync(dynamic).sort() : []) {
    const match = /^stack-(.+)\.ya?ml$/.exec(name);
    if (!match) continue;
    const file = path.join(dynamic, name);
    const text = fs.readFileSync(file, "utf-8");
    let head: Owner | undefined;
    let named: string | undefined;
    if (text.startsWith(HEADER)) {
      try {
        const header: unknown = JSON.parse(text.split("\n", 1)[0]!.slice(HEADER.length));
        head = owner(header, file);
        if (isObject(header) && typeof header.stack === "string") named = header.stack;
      } catch (e) {
        if (e instanceof AdoptError) throw e;
        return bad(file);
      }
    }
    const project = match[1]!;
    const stack = (head ? named : claimOf(claimed, project, text)?.stack) ?? project;
    files.push({ project, stack, file, text, ...(head ? { head } : {}) });
  }
  const dead = await deadStacks(claimed, files, ctx.exec);
  const owners = [...claimed].filter(([stack]) => !dead.has(stack)).map(([, own]) => own);
  const sets: StackSet[] = [];
  for (const { project, stack, file, text, head } of files) {
    if (dead.has(stack)) continue;
    if (head) owners.push(head);
    const own = head ?? claimOf(claimed, project, text)?.own ?? bad(file);
    sets.push({ owner: own.id, set: project, routes: routesOf(text, file, own, ctx) });
  }
  return {
    sets,
    owners,
    dropped: [...dead.values()].sort((a, b) => a.stack.localeCompare(b.stack)),
    droppedNetworks: networksOfGone(files, dead, ctx),
  };
}

function assertDensKnowMarker(owners: Owner[]): void {
  const old = [...new Set(owners.filter((o) => o.edgeMarker !== 1).map((o) => o.id))];
  if (old.length) throw new AdoptError("den_too_old", old);
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

function inspectEdge(exec: Exec, name: string, folder: string): RunningEdge {
  let result: ReturnType<Exec>;
  try {
    result = exec("docker", ["inspect", "--type", "container", name], { timeout: 30_000 });
  } catch {
    result = { code: 1, out: "", err: "" };
  }
  const running = result.code === 0 ? parseEdgeInspect(result.out) : null;
  if (!running?.running) throw new AdoptError("not_running", [name]);
  const first: unknown = (JSON.parse(result.out) as unknown[])[0];
  const config = isObject(first) && isObject(first.Config) ? first.Config : {};
  const labels = isObject(config.Labels) ? config.Labels : {};
  const label = labels["den.edge.root"];
  if (typeof label !== "string" || real(path.resolve(label)) !== real(path.resolve(folder)))
    throw new AdoptError("not_an_edge_folder", [typeof label === "string" ? label : ""]);
  return running;
}

interface Derived {
  text: string;
  org: string;
}

interface Candidate {
  org: string;
  folder: string;
  publish: boolean;
  http: number;
  https: number;
  addresses?: string[];
  httpsOn: boolean;
  image: string;
  mounts: Record<string, string>;
  networks: string[];
  args: string[];
  proxyIps?: string[];
  idle?: number;
}

const candidateConfig = (c: Candidate): EdgeConfig => ({
  org: c.org,
  domain: "localhost",
  aliases: [],
  image: c.image,
  workspaces: [],
  routes: {},
  ports: c.publish ? { http: c.http, https: c.https } : null,
  publishAddresses: c.addresses,
  stateDir: c.folder,
  tls: c.httpsOn ? { strategy: "mkcert", ca: null } : { strategy: "none" },
  tlsFrom: "explicit",
  httpsRedirect: true,
  dockerLabels: null,
  include: null,
  mounts: c.mounts,
  networks: c.networks,
  args: c.args,
  proxyProtocolTrustedIps: c.proxyIps,
  upstreamIdleSeconds: c.idle,
});

function bound(value: string | undefined): { port: number; addresses: string[] } | null | undefined {
  if (value === undefined) return undefined;
  if (/^\d+$/.test(value)) return { port: Number(value), addresses: [] };
  const entries = value.split(", ").map((e) => /^(\[[^\]]+\]|[^:\s]+):(\d+)$/.exec(e));
  if (entries.some((e) => !e)) return null;
  const ports = new Set(entries.map((e) => e![2]));
  if (ports.size !== 1) return null;
  return { port: Number([...ports][0]), addresses: entries.map((e) => e![1]!) };
}

function derive(running: RunningEdge, container: string, folder: string, stackNetworks: ReadonlySet<string>): Derived {
  const spec = { ...running.spec, networks: running.spec.networks.filter((n) => !stackNetworks.has(n)) };
  const org = container.slice(0, -EDGE_SUFFIX.length);
  if (EDGE_ACCESS_DIR in spec.mounts || spec.command.some((f) => /^--accesslog(=|\.filepath=)/i.test(f)))
    throw new AdoptError("unsupported_setting", ["access_log"]);
  const unsupported = new Set<string>();
  const publish = Object.keys(spec.ports).length > 0;
  const http = bound(spec.ports["80"]);
  const https = bound(spec.ports["443"]);
  if (publish && !http) unsupported.add("ports");
  if (https === null) unsupported.add("ports");
  if (http && https && JSON.stringify([...http.addresses].sort()) !== JSON.stringify([...https.addresses].sort()))
    unsupported.add("publish_addresses");
  const mounts: Record<string, string> = {};
  for (const [dest, source] of Object.entries(spec.mounts)) {
    if (STANDARD_MOUNTS.has(dest)) continue;
    if (source.startsWith("volume:")) unsupported.add(`mount ${dest}`);
    else mounts[source] = dest;
  }
  let proxyIps: string[] | undefined;
  let idle: number | undefined;
  for (const flag of spec.command) {
    const at = flag.indexOf("=");
    const key = (at < 0 ? flag : flag.slice(0, at)).toLowerCase();
    const value = at < 0 ? "" : flag.slice(at + 1);
    if (key === "--entrypoints.web.proxyprotocol.trustedips") proxyIps = value.split(",");
    else if (key === "--serverstransport.forwardingtimeouts.idleconntimeout") {
      const seconds = /^(\d+)s$/.exec(value);
      if (seconds) idle = Number(seconds[1]) === 1 ? undefined : Number(seconds[1]);
      else unsupported.add("upstream_idle_seconds");
    }
  }
  const base: Candidate = {
    org,
    folder,
    publish,
    http: http?.port ?? 80,
    https: https?.port ?? 443,
    addresses: http?.addresses.length ? http.addresses : undefined,
    httpsOn: https ? true : !publish && "/etc/edge/certs" in spec.mounts,
    image: spec.image,
    mounts,
    networks: spec.networks.filter((n) => n !== container),
    args: [],
    proxyIps,
    idle,
  };
  const standard = new Set(edgeCommand(candidateConfig(base)));
  const args: string[] = [];
  for (const flag of spec.command) {
    if (standard.has(flag)) continue;
    if (/^--providers\.docker/i.test(flag)) {
      unsupported.add("docker_labels");
      continue;
    }
    try {
      if (parseEdgeArgs([flag]).dropped.length) unsupported.add(flag);
      else args.push(flag);
    } catch {
      unsupported.add(flag);
    }
  }
  if (unsupported.size) throw new AdoptError("unsupported_setting", [...unsupported]);
  const candidate: Candidate = { ...base, args };
  const withReadLimit = readTimeoutArgs(base.httpsOn ? ["web", "websecure"] : ["web"], spec.command);
  const left = edgeSpecChanges(
    { ...spec, command: [...spec.command, ...withReadLimit] },
    renderedEdgeSpec(candidateConfig(candidate), folder, null),
    real,
  );
  if (left.length) throw new AdoptError("unsupported_setting", left.map((c) => c.field));
  return {
    org,
    text: yaml.stringify({
      publish,
      ports: { http: candidate.http, https: candidate.https },
      image: candidate.image,
      ...(candidate.networks.length ? { networks: candidate.networks } : {}),
      ...(Object.keys(mounts).length ? { mounts } : {}),
      ...(args.length ? { args } : {}),
      ...(candidate.addresses ? { publish_addresses: candidate.addresses } : {}),
      ...(proxyIps ? { proxy_protocol: { trusted_ips: proxyIps } } : {}),
      ...(idle === undefined ? {} : { upstream_idle_seconds: idle }),
    }),
  };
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

const count = (sets: StackSet[]): number => sets.reduce((n, s) => n + s.routes.length, 0);

function backUp(folder: string, settingsFile: string): Kept {
  const backup = path.join(folder, BACKUP_DIR);
  const at = (...p: string[]): string => path.join(folder, ...p);
  const kept: Kept = {
    settings: fs.existsSync(settingsFile),
    registry: fs.existsSync(at("registry.json")),
    applied: fs.existsSync(at("compose.applied.yml")),
    routes: fs.existsSync(at("dynamic", "routes.yml")),
    certs: fs.existsSync(at("certs")),
    token: fs.existsSync(at("admin-token")),
  };
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  fs.copyFileSync(at("compose.yml"), path.join(backup, "compose.yml"));
  if (kept.settings) fs.copyFileSync(settingsFile, path.join(backup, "config.yml"));
  if (kept.registry) fs.copyFileSync(at("registry.json"), path.join(backup, "registry.json"));
  if (kept.applied) fs.copyFileSync(at("compose.applied.yml"), path.join(backup, "compose.applied.yml"));
  if (kept.routes) fs.copyFileSync(at("dynamic", "routes.yml"), path.join(backup, "routes.yml"));
  if (kept.certs) fs.cpSync(at("certs"), path.join(backup, "certs"), { recursive: true });
  return kept;
}

function copyInto(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyInto(source, target);
    else fs.copyFileSync(source, target);
  }
}

function prune(dir: string, original: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    const counterpart = path.join(original, entry.name);
    if (!fs.existsSync(counterpart)) fs.rmSync(target, { recursive: true, force: true });
    else if (entry.isDirectory()) prune(target, counterpart);
  }
}

function restore(folder: string, settingsFile: string, kept: Kept): void {
  const backup = path.join(folder, BACKUP_DIR);
  const at = (...p: string[]): string => path.join(folder, ...p);
  const back = (name: string, to: string, had: boolean): void => {
    if (had) fs.copyFileSync(path.join(backup, name), to);
    else fs.rmSync(to, { force: true });
  };
  back("config.yml", settingsFile, kept.settings);
  back("registry.json", at("registry.json"), kept.registry);
  back("compose.applied.yml", at("compose.applied.yml"), kept.applied);
  back("routes.yml", at("dynamic", "routes.yml"), kept.routes);
  if (fs.existsSync(path.join(backup, "compose.yml"))) fs.copyFileSync(path.join(backup, "compose.yml"), at("compose.yml"));
  if (kept.certs) {
    copyInto(path.join(backup, "certs"), at("certs"));
    prune(at("certs"), path.join(backup, "certs"));
  } else fs.rmSync(at("certs"), { recursive: true, force: true });
  if (!kept.token) fs.rmSync(at("admin-token"), { force: true });
  fs.rmSync(at("api.sock"), { force: true });
}

const dropBackup = (folder: string): void => fs.rmSync(path.join(folder, BACKUP_DIR), { recursive: true, force: true });

function serviceLabelIn(settingsFile: string): string | undefined {
  try {
    return readSettings(settingsFile).serviceLabel;
  } catch {
    return undefined;
  }
}

export async function adopt(input: AdoptInput): Promise<AdoptResult> {
  const { folder, stateDir, settingsFile } = input;
  const container = containerName(folder);
  return locked(stateDir, () =>
    inFolder(folder, input.lockWaitMs, async (touch) => {
      const exec = touching(input.exec, touch);
      if (fs.existsSync(markerOf(folder))) throw new AdoptError("already_adopted", [folder]);
      const existing = pointerRoot(stateDir);
      if (existing) throw new AdoptError("already_adopted", [existing]);
      const running = inspectEdge(exec, container, folder);
      const { sets, owners, dropped, droppedNetworks } = await readStacks(folder, { exec, edgeNetworks: running.spec.networks });
      assertDensKnowMarker(owners);
      const stackNetworks = new Set([
        ...sets.flatMap((s) => s.routes.flatMap((r) => ("network" in r.to ? [r.to.network] : []))),
        ...droppedNetworks,
      ]);
      stackNetworks.delete(container);
      const derived = derive(running, container, folder, stackNetworks);
      const label = serviceLabelIn(settingsFile);

      const kept = backUp(folder, settingsFile);
      let pointer = false;
      try {
        await importAll(folder, sets);
        fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
        const labelLine = label ? `service_label: ${label}\n` : "";
        writeFileAtomic(settingsFile, derived.text + labelLine, { mode: 0o600 });
        writeFileAtomic(markerOf(folder), JSON.stringify({ api: 1, container, org: derived.org, settingsFile, kept }, null, 2));
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        writeFileAtomic(pointerFile(stateDir), JSON.stringify({ root: folder }), { mode: 0o600 });
        pointer = true;
      } catch (e) {
        restore(folder, settingsFile, kept);
        dropBackup(folder);
        fs.rmSync(markerOf(folder), { force: true });
        if (pointer) fs.rmSync(pointerFile(stateDir), { force: true });
        throw e;
      }
      return { container, claims: count(sets), dropped };
    }),
  );
}

function unmark(folder: string, root: string): void {
  if (!fs.existsSync(markerOf(folder))) return;
  const mark = readJson(markerOf(folder));
  if (isObject(mark) && mark.importedInto === root) fs.rmSync(markerOf(folder), { force: true });
}

function inFolders<T>(folders: string[], waitMs: number | undefined, work: () => Promise<T>): Promise<T> {
  const [first, ...rest] = folders;
  return first === undefined ? work() : inFolder(first, waitMs, () => inFolders(rest, waitMs, work));
}

export async function undoAdopt(input: Pick<AdoptInput, "stateDir" | "settingsFile" | "lockWaitMs">): Promise<void> {
  const root = pointerRoot(input.stateDir);
  const marker = root ? readJson(markerOf(root)) : undefined;
  if (!root || !isObject(marker) || !isObject(marker.kept)) throw new AdoptError("not_adopted", [input.stateDir]);
  const kept = marker.kept as unknown as Kept;
  await locked(root, () =>
    inFolder(root, input.lockWaitMs, () => {
      const imported = importedFolders(marker).sort();
      return inFolders(imported.filter((f) => fs.existsSync(f)), input.lockWaitMs, async () => {
        restore(root, input.settingsFile, kept);
        for (const folder of imported) unmark(folder, root);
        fs.rmSync(markerOf(root), { force: true });
        fs.rmSync(pointerFile(input.stateDir), { force: true });
        dropBackup(root);
      });
    }),
  );
}

export async function importEdge(input: AdoptInput): Promise<AdoptResult> {
  const { folder, stateDir } = input;
  const root = pointerRoot(stateDir);
  if (!root) throw new AdoptError("not_adopted", [stateDir]);
  const container = containerName(folder);
  if (fs.existsSync(markerOf(folder))) throw new AdoptError("already_adopted", [folder]);
  return locked(root, () =>
    inFolder(root, input.lockWaitMs, () =>
      inFolder(folder, input.lockWaitMs, async (touch) => {
        if (fs.existsSync(markerOf(folder))) throw new AdoptError("already_adopted", [folder]);
        const exec = touching(input.exec, touch);
        const { sets, owners, dropped } = await readStacks(folder, { exec, edgeNetworks: [] });
        assertDensKnowMarker(owners);
        const main = readJson(markerOf(root));
        if (!isObject(main)) throw new AdoptError("not_adopted", [markerOf(root)]);
        const before = JSON.stringify(main, null, 2);
        const imported = [...new Set([...importedFolders(main), folder])];
        try {
          writeFileAtomic(markerOf(root), JSON.stringify({ ...main, imported }, null, 2));
          writeFileAtomic(markerOf(folder), JSON.stringify({ api: 1, importedInto: root }));
          await importAll(root, sets);
        } catch (e) {
          fs.rmSync(markerOf(folder), { force: true });
          writeFileAtomic(markerOf(root), before);
          throw e;
        }
        return { container, claims: count(sets), dropped };
      }),
    ),
  );
}
