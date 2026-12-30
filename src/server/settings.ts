import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as yaml from "yaml";
import type { Domain } from "../api/types.js";
import { parsePublishAddresses } from "../edge/publish-addresses.js";
import { DEFAULT_TRAEFIK_IMAGE } from "../edge/render.js";
import type { EdgePorts } from "../edge/types.js";
import { DEFAULT_POOL } from "../registry/registry.js";
import { denRequest } from "../registry/validate.js";

export class SettingsError extends Error {
  constructor(
    readonly key: string,
    file: string,
  ) {
    super(`${file}: "${key}" is not a setting this server can use`);
  }
}

export interface Settings {
  publish: boolean;
  ports: EdgePorts;
  portPool: readonly [number, number];
  domains: Domain[];
  image: string;
  networks: string[];
  include: string[];
  dockerLabels: { network: string } | null;
  mounts: Record<string, string>;
  args: string[];
  publishAddresses?: string[];
  proxyProtocolTrustedIps?: string[];
  upstreamIdleSeconds?: number;
  container?: string;
  serviceLabel?: string;
}

export const defaultSettingsFile = (): string =>
  path.join(os.homedir(), ".config", "den-edge", "config.yml");

const home = (p: unknown): unknown =>
  typeof p === "string" && p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;

const isPort = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function readSettings(file: string): Settings {
  const settings: Settings = {
    publish: true,
    ports: { http: 80, https: 443 },
    portPool: DEFAULT_POOL,
    domains: [],
    image: DEFAULT_TRAEFIK_IMAGE,
    networks: [],
    include: [],
    dockerLabels: null,
    mounts: {},
    args: [],
  };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return settings;
    throw e;
  }
  const raw: unknown = yaml.parse(text) ?? {};
  const bad = (key: string): never => {
    throw new SettingsError(key, file);
  };
  if (!isObject(raw)) return bad("(the whole file)");
  for (const [key, value] of Object.entries(raw)) {
    if (key === "publish") settings.publish = typeof value === "boolean" ? value : bad(key);
    else if (key === "ports") {
      if (!isObject(value) || !isPort(value.http) || !isPort(value.https)) return bad(key);
      settings.ports = { http: value.http, https: value.https };
    } else if (key === "port_pool") {
      if (!Array.isArray(value) || value.length !== 2 || !value.every(isPort) || value[0]! > value[1]!)
        return bad(key);
      settings.portPool = [value[0]!, value[1]!];
    } else if (key === "domains") settings.domains = domains(value) ?? bad(key);
    else if (key === "image") settings.image = typeof value === "string" && value ? value : bad(key);
    else if (key === "networks") settings.networks = strings(value) ? value : bad(key);
    else if (key === "include")
      settings.include = strings(value) ? value.map((f) => home(f) as string) : bad(key);
    else if (key === "docker_labels") {
      if (!isObject(value) || typeof value.network !== "string" || !value.network) return bad(key);
      settings.dockerLabels = { network: value.network };
    } else if (key === "args") settings.args = strings(value) ? value : bad(key);
    else if (key === "mounts") {
      if (!isObject(value) || !strings(Object.values(value))) return bad(key);
      settings.mounts = Object.fromEntries(
        Object.entries(value).map(([from, to]) => [home(from) as string, to as string]),
      );
    } else if (key === "container") settings.container = containerName(value) ?? bad(key);
    else if (key === "service_label") settings.serviceLabel = serviceLabel(value) ?? bad(key);
    else if (key === "publish_addresses") settings.publishAddresses = parsePublishAddresses(value);
    else if (key === "proxy_protocol") {
      if (!isObject(value) || !strings(value.trusted_ips)) return bad(key);
      settings.proxyProtocolTrustedIps = value.trusted_ips;
    } else if (key === "upstream_idle_seconds")
      settings.upstreamIdleSeconds = Number.isInteger(value) && (value as number) > 0 ? (value as number) : bad(key);
    else return bad(key);
  }
  return settings;
}

const CONTAINER_NAME = /^[a-z0-9][a-z0-9-]*-edge$/;

function containerName(value: unknown): string | null {
  return typeof value === "string" && CONTAINER_NAME.test(value) ? value : null;
}

const SERVICE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function serviceLabel(value: unknown): string | null {
  return typeof value === "string" && SERVICE_LABEL.test(value) ? value : null;
}

export function readServiceLabel(file: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let value: unknown;
  try {
    const raw: unknown = yaml.parse(text);
    value = isObject(raw) ? raw.service_label : undefined;
  } catch {
    value = /^service_label:[ \t]*["']?(.*?)["']?[ \t]*$/m.exec(text)?.[1];
  }
  if (value === undefined) return undefined;
  const label = serviceLabel(value);
  if (label === null) throw new SettingsError("service_label", file);
  return label;
}

export const orgOfContainer = (container: string): string => container.slice(0, -"-edge".length);

function domains(value: unknown): Domain[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.length) return [];
  const expanded = value.map((d: unknown) => {
    if (!isObject(d) || !isObject(d.tls)) return d;
    return { ...d, tls: Object.fromEntries(Object.entries(d.tls).map(([k, v]) => [k, home(v)])) };
  });
  try {
    return denRequest({ label: "settings", root: "/", names: [], domains: expanded }).domains.map(
      (d) => ({ name: d.name, aliases: d.aliases ?? [], tls: d.tls ?? { strategy: "mkcert" as const } }),
    );
  } catch {
    return null;
  }
}
