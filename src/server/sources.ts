import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { EdgeError } from "../api/errors.js";
import type { Registry } from "../registry/registry.js";
import type { Route } from "../api/types.js";
import { assertId, routeList } from "../registry/validate.js";
import { UPSTREAM_TRANSPORT } from "../edge/render.js";
import { routeFileProblem } from "../edge/route-file.js";

export type RejectedCode =
  | "name_taken"
  | "unparsable"
  | "bad_file"
  | "reserved_name"
  | "edge_proof"
  | "duplicate_name"
  | "no_routers"
  | "no_services"
  | "unreadable"
  | "unknown_service";

export interface Rejected {
  source: string;
  code: RejectedCode;
  host?: string;
  owner?: string;
  reason?: string;
}

export const FILE_OWNER_PREFIX = "file-";
export const INCLUDE_PREFIX = "inc-";

const YAML_FILE = /\.ya?ml$/;
const ADMIN = { admin: true } as const;

function filesIn(dir: string): string[] | null {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && YAML_FILE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

const setOf = (file: string): string => `${FILE_OWNER_PREFIX}${file}`;

interface Wanted {
  owner: string;
  routes: Route[];
}

const same = (a: Route[], b: Route[]): boolean =>
  JSON.stringify(a.map(({ host, to }) => ({ host, to }))) === JSON.stringify(b.map(({ host, to }) => ({ host, to })));

export async function syncRoutesDir(registry: Registry, dir: string): Promise<Rejected[]> {
  const listed = filesIn(dir);
  if (listed === null) return [{ source: path.basename(dir), code: "unreadable" }];
  const rejected: Rejected[] = [];
  const wanted = new Map<string, Wanted>();
  const keep = new Set<string>();
  for (const file of listed) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, file), "utf-8");
    } catch {
      rejected.push({ source: file, code: "unreadable" });
      keep.add(setOf(file));
      continue;
    }
    let doc: { version?: unknown; owner?: unknown; routes?: unknown } | null;
    try {
      doc = yaml.parse(text) as typeof doc;
    } catch {
      rejected.push({ source: file, code: "unparsable" });
      continue;
    }
    try {
      if (!doc || doc.version !== 1 || typeof doc.owner !== "string") throw new EdgeError("bad_request");
      assertId(doc.owner, "owner");
      wanted.set(setOf(file), { owner: `${FILE_OWNER_PREFIX}${doc.owner}`, routes: routeList(doc.routes) });
    } catch (e) {
      if (e instanceof EdgeError) rejected.push({ source: file, code: "bad_file", reason: e.code });
      else throw e;
    }
  }
  const existing = new Map<string, Wanted>();
  for (const r of registry.routes())
    if (r.set?.startsWith(FILE_OWNER_PREFIX) && r.owner.startsWith(FILE_OWNER_PREFIX)) {
      const e = existing.get(r.set) ?? { owner: r.owner, routes: [] };
      e.routes.push({ host: r.host, to: r.to });
      existing.set(r.set, e);
    }
  const changed = (set: string): boolean => {
    const w = wanted.get(set);
    const e = existing.get(set);
    return !w || !e || e.owner !== w.owner || !same(e.routes, w.routes);
  };
  for (const [set, e] of existing)
    if (!keep.has(set) && changed(set)) await registry.deleteRoutes(e.owner, set, ADMIN);
  for (const [set, w] of wanted) {
    if (existing.has(set) && !changed(set)) continue;
    try {
      await registry.putRoutes(w.owner, set, w.routes, ADMIN);
    } catch (e) {
      if (e instanceof EdgeError && e.code === "name_taken")
        rejected.push({ source: set.slice(FILE_OWNER_PREFIX.length), code: "name_taken", host: e.host, owner: e.owner });
      else if (e instanceof EdgeError)
        rejected.push({ source: set.slice(FILE_OWNER_PREFIX.length), code: "bad_file", reason: e.code });
      else throw e;
    }
  }
  return rejected;
}

export interface IncludedFile {
  name: string;
  text: string;
}

const hostsOf = (rule: string): string[] =>
  [...rule.matchAll(/\bHost\(([^)]*)\)/g)].flatMap((m) =>
    [...m[1]!.matchAll(/[`"']([^`"']+)[`"']/g)].map((q) => q[1]!.toLowerCase()),
  );

function namesIn(doc: unknown): string[] {
  const http = (doc as { http?: Record<string, unknown> } | null)?.http;
  if (!http || typeof http !== "object") return [];
  return ["routers", "services", "middlewares", "serversTransports"].flatMap((kind) => {
    const group = http[kind];
    return group && typeof group === "object" ? Object.keys(group).map((n) => `${kind}.${n}`) : [];
  });
}

function rulesIn(doc: unknown): string[] {
  const routers = (doc as { http?: { routers?: Record<string, { rule?: unknown }> } } | null)?.http?.routers;
  return Object.values(routers ?? {}).flatMap((r) => (typeof r?.rule === "string" ? [r.rule] : []));
}

const OWN_NAME = /^(den-|route-|proof-|to-https$)/;

export function readIncludes(
  folders: string[],
  registry: Registry,
): { files: IncludedFile[]; rejected: Rejected[]; keep: string[] } {
  const keep: string[] = [];
  const files: IncludedFile[] = [];
  const rejected: Rejected[] = [];
  const claims = registry.claims();
  const taken = new Set<string>();
  for (const folder of folders) {
    const tag = createHash("sha256").update(folder).digest("hex").slice(0, 8);
    const listed = filesIn(folder);
    if (listed === null) {
      rejected.push({ source: path.basename(folder), code: "unreadable" });
      keep.push(`${INCLUDE_PREFIX}${tag}-`);
      continue;
    }
    for (const file of listed) {
      const source = `${path.basename(folder)}/${file}`;
      let text: string;
      let doc: unknown;
      try {
        text = fs.readFileSync(path.join(folder, file), "utf-8");
      } catch {
        rejected.push({ source, code: "unreadable" });
        keep.push(`${INCLUDE_PREFIX}${tag}-${file}`);
        continue;
      }
      try {
        doc = yaml.parse(text);
      } catch {
        rejected.push({ source, code: "unparsable" });
        continue;
      }
      const problem = routeFileProblem(text);
      const names = namesIn(doc);
      const claimed = rulesIn(doc)
        .flatMap(hostsOf)
        .map((host) => claims.find((c) => c.host === host))
        .find((c) => c !== undefined);
      const clash = names.find((n) => taken.has(n));
      if (problem) rejected.push({ source, code: problem.code, reason: problem.reason });
      else if (names.some((n) => OWN_NAME.test(n.slice(n.indexOf(".") + 1)) || n.endsWith(`.${UPSTREAM_TRANSPORT}`)))
        rejected.push({ source, code: "reserved_name" });
      else if (/x-den-edge-proof/i.test(text)) rejected.push({ source, code: "edge_proof" });
      else if (claimed) rejected.push({ source, code: "name_taken", host: claimed.host, owner: claimed.owner });
      else if (clash) rejected.push({ source, code: "duplicate_name", reason: clash });
      else {
        for (const n of names) taken.add(n);
        files.push({ name: `${INCLUDE_PREFIX}${tag}-${file}${file.endsWith(".yml") ? "" : ".yml"}`, text });
      }
    }
  }
  return { files, rejected, keep };
}
