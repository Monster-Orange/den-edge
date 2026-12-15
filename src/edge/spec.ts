import * as path from "path";
import {
  edgeCommand,
  edgeHttps,
  EDGE_LIVE_DIR,
  edgeNames,
  dockerProxyName,
  EDGE_ACCESS_DIR,
} from "./render.js";
import { boundPort } from "./publish-addresses.js";
import type { EdgeConfig } from "./types.js";

export interface EdgeSpec {
  image: string;
  imageId: string | null;
  command: string[];
  ports: Record<string, string>;
  mounts: Record<string, string>;
  networks: string[];
}

export interface RunningEdge {
  id: string;
  running: boolean;
  startedAt: string | null;
  spec: EdgeSpec;
}

export interface EdgeChange {
  field: string;
  old: string;
  new: string;
}

export type EdgeUpKind = "started" | "current" | "recreated";

export interface EdgeUpOutcome {
  kind: EdgeUpKind;
  changes: EdgeChange[];
  downSeconds: number | null;
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function parseEdgeInspect(json: string): RunningEdge | null {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  const c = obj(Array.isArray(v) ? v[0] : v);
  if (!str(c.Id)) return null;
  const config = obj(c.Config);
  const state = obj(c.State);
  const host = obj(c.HostConfig);
  const ports: Record<string, string> = {};
  for (const [k, binds] of Object.entries(obj(host.PortBindings))) {
    const bound = boundPort(Array.isArray(binds) ? binds.map(obj) : []);
    if (bound) ports[k.replace(/\/tcp$/, "")] = bound;
  }
  const mounts: Record<string, string> = {};
  for (const m of Array.isArray(c.Mounts) ? c.Mounts : []) {
    const mm = obj(m);
    if (!str(mm.Destination)) continue;
    mounts[str(mm.Destination)] =
      str(mm.Type) === "volume" ? `volume:${str(mm.Name)}` : str(mm.Source);
  }
  const cmd = Array.isArray(config.Cmd)
    ? (config.Cmd as unknown[]).filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  return {
    id: str(c.Id),
    running: str(state.Status) === "running",
    startedAt: str(state.StartedAt) || null,
    spec: {
      image: str(config.Image),
      imageId: str(c.Image) || null,
      command: cmd,
      ports,
      mounts,
      networks: Object.keys(obj(obj(c.NetworkSettings).Networks)).sort(),
    },
  };
}

export function renderedEdgeSpec(
  cfg: EdgeConfig,
  root: string,
  imageId: string | null = null,
): EdgeSpec {
  const n = edgeNames(cfg.org);
  const proxy = dockerProxyName(cfg.org);
  const labels = cfg.dockerLabels;
  const external = [
    ...new Set([...(labels ? [labels.network] : []), ...cfg.networks]),
  ].filter((x) => x !== n.network && x !== proxy);
  const ports: Record<string, string> = {};
  if (cfg.ports) {
    const bound = (port: number) =>
      boundPort(
        (cfg.publishAddresses ?? [""]).map((HostIp) => ({
          HostIp,
          HostPort: String(port),
        })),
      )!;
    ports["80"] = bound(cfg.ports.http);
    if (edgeHttps(cfg)) ports["443"] = bound(cfg.ports.https);
  }
  const mounts: Record<string, string> = {
    "/etc/edge/dynamic": path.join(root, "dynamic"),
    [EDGE_LIVE_DIR]: `volume:${n.live}`,
  };
  if (cfg.tls.strategy === "mkcert")
    mounts["/etc/edge/certs"] = path.join(root, "certs");
  for (const [hostPath, target] of Object.entries(cfg.mounts))
    mounts[target] = hostPath;
  if (cfg.accessLog?.enabled)
    mounts[EDGE_ACCESS_DIR] = path.join(root, "access");
  return {
    image: cfg.image,
    imageId,
    command: edgeCommand(cfg),
    ports,
    mounts,
    networks: [n.network, ...(labels ? [proxy] : []), ...external].sort(),
  };
}

const NONE = "none";
const shortId = (s: string) =>
  s.replace(/(sha256:[0-9a-f]{12})[0-9a-f]+/g, "$1");
const flag = (s: string): [string, string] => {
  const i = s.indexOf("=");
  return i < 0 ? [s, "on"] : [s.slice(0, i), s.slice(i + 1)];
};

function mapChanges(
  a: Record<string, string>,
  b: Record<string, string>,
  field: (k: string) => string,
  norm: (v: string) => string = (v) => v,
): EdgeChange[] {
  const out: EdgeChange[] = [];
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const o = a[k] === undefined ? NONE : a[k];
    const nw = b[k] === undefined ? NONE : b[k];
    if (norm(o) !== norm(nw)) out.push({ field: field(k), old: o, new: nw });
  }
  return out;
}

export function edgeSpecChanges(
  running: EdgeSpec,
  rendered: EdgeSpec,
  real: (p: string) => string = (p) => p,
): EdgeChange[] {
  const out: EdgeChange[] = [];
  if (running.image !== rendered.image)
    out.push({
      field: "image",
      old: shortId(running.image),
      new: shortId(rendered.image),
    });
  else if (
    running.imageId &&
    rendered.imageId &&
    running.imageId !== rendered.imageId
  )
    out.push({
      field: "image",
      old: `${running.image} (${shortId(running.imageId)})`,
      new: `${rendered.image} (${shortId(rendered.imageId)})`,
    });
  const flags = (cmd: string[]) =>
    Object.fromEntries(cmd.map(flag)) as Record<string, string>;
  out.push(
    ...mapChanges(flags(running.command), flags(rendered.command), (k) => k),
  );
  out.push(...mapChanges(running.ports, rendered.ports, (k) => `port ${k}`));
  out.push(
    ...mapChanges(
      running.mounts,
      rendered.mounts,
      (k) => `mount ${k}`,
      (v) => (v === NONE ? v : real(v.replace(/^\/host_mnt(?=\/)/, ""))),
    ),
  );
  const nets = (l: string[]) => [...l].sort().join(", ") || NONE;
  if (nets(running.networks) !== nets(rendered.networks))
    out.push({
      field: "networks",
      old: nets(running.networks),
      new: nets(rendered.networks),
    });
  return out;
}

export function edgeUpOutcome(
  before: RunningEdge | null,
  after: RunningEdge | null,
  changes: EdgeChange[],
  t: { began: number; ended: number },
): EdgeUpOutcome {
  if (!before || !before.running)
    return { kind: "started", changes: [], downSeconds: null };
  if (after && after.id === before.id && after.startedAt === before.startedAt)
    return { kind: "current", changes: [], downSeconds: null };
  const started = after?.startedAt ? Date.parse(after.startedAt) : NaN;
  const ms =
    Number.isFinite(started) && started >= t.began
      ? started - t.began
      : t.ended - t.began;
  return {
    kind: "recreated",
    changes,
    downSeconds: Math.max(1, Math.round(ms / 1000)),
  };
}

export function edgeChangesText(changes: readonly EdgeChange[]): string {
  return changes.map((c) => `${c.field}: ${c.old} → ${c.new}`).join(", ");
}

export function edgeUpLine(o: EdgeUpOutcome): string {
  if (o.kind === "started") return "Edge started";
  if (o.kind === "current") return "Edge up to date, nothing restarted";
  const why = o.changes.length
    ? edgeChangesText(o.changes)
    : "its settings changed";
  return `Edge recreated because ${why}; it was unreachable for about ${o.downSeconds ?? 1} s`;
}
