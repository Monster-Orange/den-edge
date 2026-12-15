import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";

export type RouteFileProblem = {
  code:
    | "no_routers"
    | "no_services"
    | "unknown_service"
    | "name_taken"
    | "unparsable";
  reason: string;
};

type Http = {
  routers?: Record<string, { service?: string }>;
  services?: Record<string, unknown>;
};

export function routeFileProblem(text: string): RouteFileProblem | null {
  let doc: { http?: Http | null } | null;
  try {
    doc = yaml.parse(text) as { http?: Http | null } | null;
  } catch (e) {
    return {
      code: "unparsable",
      reason: (e as Error).message.split("\n")[0],
    };
  }
  if (doc?.http === undefined) return null;
  const routers = Object.entries(doc.http?.routers ?? {});
  if (!routers.length)
    return { code: "no_routers", reason: "it has no routers" };
  const services = doc.http?.services;
  if (services !== undefined && !Object.keys(services ?? {}).length)
    return { code: "no_services", reason: "it has an empty services map" };
  const known = new Set(Object.keys(services ?? {}));
  for (const [name, router] of routers) {
    const service = router?.service ?? "";
    if (!service.includes("@") && !known.has(service))
      return {
        code: "unknown_service",
        reason: `router ${name} names a service that is not in the file`,
      };
  }
  return null;
}

function names(text: string): string[] {
  try {
    const http = (yaml.parse(text) as { http?: Http | null } | null)?.http;
    return [
      ...Object.keys(http?.routers ?? {}).map((n) => `routers.${n}`),
      ...Object.keys(http?.services ?? {}).map((n) => `services.${n}`),
    ];
  } catch {
    return [];
  }
}

export function routeFileNameClash(
  text: string,
  dir: string,
  self: string,
): RouteFileProblem | null {
  const mine = new Set(names(text));
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  } catch {
    return null;
  }
  for (const f of files) {
    if (f === self) continue;
    let other: string;
    try {
      other = fs.readFileSync(path.join(dir, f), "utf-8");
    } catch {
      continue;
    }
    const clash = names(other).find((n) => mine.has(n));
    if (clash)
      return {
        code: "name_taken",
        reason: `${clash} is also defined in ${f}`,
      };
  }
  return null;
}

export class RouteFileError extends Error {
  constructor(
    readonly code: `${"stack" | "edge"}_routes.${RouteFileProblem["code"]}`,
    what: string,
    reason: string,
  ) {
    super(
      `${what}: route file not written, the edge would reject it and drop every route: ${reason} (${code})`,
    );
  }
}
