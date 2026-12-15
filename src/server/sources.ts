import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { EdgeError } from "../api/errors.js";
import type { Registry } from "../registry/registry.js";
import { routeList } from "../registry/validate.js";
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

function filesIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && YAML_FILE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

const setOf = (file: string): string => `${FILE_OWNER_PREFIX}${file}`;

export async function syncRoutesDir(registry: Registry, dir: string): Promise<Rejected[]> {
  const rejected: Rejected[] = [];
  const present = new Set<string>();
  const files = filesIn(dir);
  for (const file of files) {
    let doc: { version?: unknown; owner?: unknown; routes?: unknown } | null;
    try {
      doc = yaml.parse(fs.readFileSync(path.join(dir, file), "utf-8")) as typeof doc;
    } catch {
      rejected.push({ source: file, code: "unparsable" });
      continue;
    }
    try {
      if (!doc || doc.version !== 1 || typeof doc.owner !== "string") throw new EdgeError("bad_request");
      const owner = `${FILE_OWNER_PREFIX}${doc.owner}`;
      routeList(doc.routes);
      await registry.putRoutes(owner, setOf(file), doc.routes, ADMIN);
      present.add(`${owner}\u0000${setOf(file)}`);
    } catch (e) {
      if (e instanceof EdgeError && e.code === "name_taken")
        rejected.push({ source: file, code: "name_taken", host: e.host, owner: e.owner });
      else if (e instanceof EdgeError) rejected.push({ source: file, code: "bad_file", reason: e.code });
      else throw e;
    }
  }
  const stale = new Map<string, [string, string]>();
  for (const r of registry.routes())
    if (r.set?.startsWith(FILE_OWNER_PREFIX) && r.owner.startsWith(FILE_OWNER_PREFIX))
      stale.set(`${r.owner}\u0000${r.set}`, [r.owner, r.set]);
  for (const [id, [owner, set]] of stale)
    if (!present.has(id) && !rejected.some((x) => setOf(x.source) === set)) await registry.deleteRoutes(owner, set, ADMIN);
  return rejected;
}

export interface IncludedFile {
  name: string;
  text: string;
}

const hostsOf = (rule: string): string[] =>
  [...rule.matchAll(/\bHost\(([^)]*)\)/g)].flatMap((m) =>
    [...m[1]!.matchAll(/[`"']([^`"']+)[`"']/g)].map((q) => q[1]!),
  );

function namesIn(doc: unknown): string[] {
  const http = (doc as { http?: Record<string, unknown> } | null)?.http;
  if (!http || typeof http !== "object") return [];
  return ["routers", "services", "middlewares"].flatMap((kind) => {
    const group = http[kind];
    return group && typeof group === "object" ? Object.keys(group).map((n) => `${kind}.${n}`) : [];
  });
}

function rulesIn(doc: unknown): string[] {
  const routers = (doc as { http?: { routers?: Record<string, { rule?: unknown }> } } | null)?.http?.routers;
  return Object.values(routers ?? {}).flatMap((r) => (typeof r?.rule === "string" ? [r.rule] : []));
}

export function readIncludes(
  folders: string[],
  registry: Registry,
): { files: IncludedFile[]; rejected: Rejected[] } {
  const files: IncludedFile[] = [];
  const rejected: Rejected[] = [];
  const claims = registry.claims();
  const taken = new Set<string>();
  for (const folder of folders) {
    const tag = createHash("sha256").update(folder).digest("hex").slice(0, 8);
    for (const file of filesIn(folder)) {
      const source = `${path.basename(folder)}/${file}`;
      let text: string;
      let doc: unknown;
      try {
        text = fs.readFileSync(path.join(folder, file), "utf-8");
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
      else if (names.some((n) => n.split(".")[1]!.startsWith("den-")))
        rejected.push({ source, code: "reserved_name" });
      else if (/x-den-edge-proof/i.test(text)) rejected.push({ source, code: "edge_proof" });
      else if (claimed) rejected.push({ source, code: "name_taken", host: claimed.host, owner: claimed.owner });
      else if (clash) rejected.push({ source, code: "duplicate_name", reason: clash });
      else {
        for (const n of names) taken.add(n);
        files.push({ name: `${INCLUDE_PREFIX}${tag}-${file}`, text });
      }
    }
  }
  return { files, rejected };
}
