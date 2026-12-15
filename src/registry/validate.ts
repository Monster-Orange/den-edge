import * as path from "path";
import { EdgeError } from "../api/errors.js";
import type { DenRequest, DomainRequest, Route, RouteTarget, TlsSource } from "../api/types.js";
import { assertDomain } from "../edge/render.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DOCKER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

type Bag = Record<string, unknown>;

const isObject = (v: unknown): v is Bag =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isPort = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;

const isDomain = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  try {
    assertDomain(v);
    return true;
  } catch {
    return false;
  }
};

const bad = (reason: string): never => {
  throw new EdgeError("bad_request", { reason });
};

export function assertId(v: unknown, what: string): string {
  return typeof v === "string" && ID_RE.test(v) ? v : bad(what);
}

function tlsSource(v: unknown): TlsSource | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v)) return bad("tls");
  const file = (key: string): string => {
    const p = v[key];
    return typeof p === "string" && path.isAbsolute(p) ? p : bad(`tls.${key}`);
  };
  const ca = v.ca === undefined ? {} : { ca: file("ca") };
  if (v.strategy === "none") return { strategy: "none" };
  if (v.strategy === "mkcert") return { strategy: "mkcert", ...ca };
  if (v.strategy === "files") return { strategy: "files", cert: file("cert"), key: file("key"), ...ca };
  return bad("tls.strategy");
}

function domainRequest(v: unknown): DomainRequest {
  if (!isObject(v) || !isDomain(v.name)) return bad("domains");
  const aliases = v.aliases ?? [];
  if (!Array.isArray(aliases) || !aliases.every(isDomain)) return bad("aliases");
  const tls = tlsSource(v.tls);
  return { name: v.name, aliases, ...(tls ? { tls } : {}) };
}

export function denRequest(v: unknown): DenRequest {
  if (!isObject(v)) return bad("body");
  const { label, root, names, domains, preferredPort, listening } = v;
  if (typeof label !== "string" || !label) return bad("label");
  if (typeof root !== "string" || !path.isAbsolute(root)) return bad("root");
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && LABEL_RE.test(n)))
    return bad("names");
  if (!Array.isArray(domains) || !domains.length) return bad("domains");
  if (preferredPort !== undefined && !isPort(preferredPort)) return bad("preferredPort");
  return {
    label,
    root,
    names: names as string[],
    domains: domains.map(domainRequest),
    ...(preferredPort === undefined ? {} : { preferredPort }),
    listening: listening === true,
  };
}

const invalid = (reason: string, host?: string): never => {
  throw new EdgeError("route_invalid", { reason, host });
};

function target(v: unknown, host: string): RouteTarget {
  if (!isObject(v)) return invalid("no_services", host);
  if (!isPort(v.port)) return invalid("unparsable", host);
  if (v.container === undefined && v.network === undefined) return { port: v.port };
  const { container, network } = v;
  if (typeof container !== "string" || !DOCKER_RE.test(container)) return invalid("unknown_service", host);
  if (typeof network !== "string" || !DOCKER_RE.test(network)) return invalid("unknown_service", host);
  return { container, port: v.port, network };
}

export function routeList(v: unknown): Route[] {
  if (!Array.isArray(v)) return invalid("unparsable");
  if (!v.length) return invalid("no_routers");
  const routes = v.map((entry): Route => {
    if (!isObject(entry) || !isDomain(entry.host)) return invalid("unparsable");
    return { host: entry.host, to: target(entry.to, entry.host) };
  });
  if (new Set(routes.map((r) => r.host)).size !== routes.length) return invalid("unparsable");
  return routes;
}
