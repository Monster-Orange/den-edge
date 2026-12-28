import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { renderedEdgeSpec } from "../../../src/edge/spec.js";
import type { EdgeConfig } from "../../../src/edge/types.js";
import type { Exec } from "../../../src/server/exec-type.js";

export interface FixtureOptions {
  marker?: boolean;
  accessLog?: boolean;
  extraMount?: boolean;
  volumeMount?: boolean;
  extraArg?: boolean;
  noReadLimit?: boolean;
  dockerLabels?: boolean;
  proxyIps?: string[];
  idleSeconds?: number;
  headerNetworks?: string[];
  containerNetworks?: string[];
  label?: string;
  edgeExtraNetworks?: string[];
  denGone?: boolean;
}

export interface Machine {
  root: string;
  folder: string;
  stateDir: string;
  settingsFile: string;
  calls: string[][];
  exec: Exec;
  containerId: string;
  running: boolean;
  networks: Record<string, string[]>;
  label: string;
  denRoot: string;
  up: Set<string>;
  projects: string[] | null;
  onCall?: (args: string[]) => void;
}

const stackFile = (stack: string, container: string, rule = "Host(`web.STACK.acme.localhost`)") => `http:
  routers:
    stack-${stack}-web:
      rule: ${JSON.stringify(rule.replace("STACK", stack))}
      service: stack-${stack}-web
      entryPoints: [websecure]
      tls: {}
  services:
    stack-${stack}-web:
      loadBalancer:
        servers:
          - url: http://${container}:8080
`;

const edgeConfig = (folder: string, o: FixtureOptions): EdgeConfig => ({
  org: "acme",
  domain: "acme.localhost",
  aliases: [],
  image: "traefik:v3.7.17",
  workspaces: [],
  routes: {},
  ports: { http: 80, https: 443 },
  stateDir: folder,
  tls: { strategy: "mkcert", ca: null },
  tlsFrom: "explicit",
  httpsRedirect: true,
  dockerLabels: o.dockerLabels ? { network: "apps" } : null,
  include: null,
  mounts: o.extraMount ? { "/srv/data": "/data" } : {},
  networks: o.edgeExtraNetworks ?? [],
  args: o.extraArg ? ["--log.format=json"] : [],
  proxyProtocolTrustedIps: o.proxyIps,
  upstreamIdleSeconds: o.idleSeconds,
  accessLog: o.accessLog ? { enabled: true, maskQuery: [], maskPaths: [], maxMb: 20 } : undefined,
});

export function machine(over: FixtureOptions = {}): Machine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adopt-"));
  const folder = path.join(root, "acme", "edge");
  const m: Machine = {
    root,
    folder,
    stateDir: path.join(root, "den-edge"),
    settingsFile: path.join(root, "config", "config.yml"),
    calls: [],
    containerId: "c0ffee0000000000000000000000000000000000000000000000000000000001",
    running: true,
    networks: { "shop-web-1": over.containerNetworks ?? ["acme-edge"], "blog-web-1": ["acme-edge"] },
    label: over.label ?? folder,
    denRoot: path.join(root, "den-install"),
    up: new Set(),
    projects: [],
    exec: (cmd, args) => {
      m.calls.push([cmd, ...args]);
      if (cmd !== "docker") return { code: 1, out: "", err: "unexpected" };
      m.onCall?.(args);
      if (args[0] === "version") return { code: 0, out: "27.0", err: "" };
      if (args[0] === "ps") return m.projects ? { code: 0, out: m.projects.join("\n"), err: "" } : { code: 1, out: "", err: "daemon down" };
      if (args[0] !== "inspect") return { code: 1, out: "", err: "unexpected" };
      const name = args.at(-1)!;
      if (name === "acme-edge") {
        if (!m.running) return { code: 1, out: "", err: "No such object" };
        return { code: 0, out: JSON.stringify([inspect(m, over)]), err: "" };
      }
      const nets = m.networks[name];
      if (!nets) return { code: 1, out: "", err: "No such object" };
      if (args.some((a) => a.includes(".State.Running"))) return { code: 0, out: String(m.up.has(name)), err: "" };
      return { code: 0, out: JSON.stringify(Object.fromEntries(nets.map((n) => [n, {}]))), err: "" };
    },
  };
  for (const d of ["dynamic", "claims", "certs", "ca"]) fs.mkdirSync(path.join(folder, d), { recursive: true });
  fs.writeFileSync(path.join(folder, "compose.yml"), "name: acme-edge\nservices:\n  edge:\n    container_name: acme-edge\n");
  fs.writeFileSync(path.join(folder, "dynamic", "000-den.yml"), "http:\n  routers: {}\n");
  fs.writeFileSync(path.join(folder, "dynamic", "stack-shop.yml"), stackFile("shop", "shop-web-1"));
  if (!over.denGone) fs.mkdirSync(m.denRoot);
  const owner = { id: "den1", name: "acme", root: m.denRoot, ...(over.marker === false ? {} : { edgeMarker: 1 }) };
  if (over.headerNetworks) {
    const header = { ...owner, stack: "shop", networks: over.headerNetworks };
    fs.writeFileSync(path.join(folder, "dynamic", "stack-shop.yml"), `# den-claim: ${JSON.stringify(header)}\n${stackFile("shop", "shop-web-1")}`);
  }
  fs.writeFileSync(path.join(folder, "claims", "shop.json"), JSON.stringify(owner));
  fs.writeFileSync(path.join(folder, "certs", "edge.pem"), "cert");
  return m;
}

function inspect(m: Machine, o: FixtureOptions) {
  const spec = renderedEdgeSpec(edgeConfig(m.folder, o), m.folder, "sha256:abc");
  const mounts = Object.entries(spec.mounts).map(([Destination, source]) =>
    source.startsWith("volume:")
      ? { Type: "volume", Name: source.slice(7), Destination }
      : { Type: "bind", Source: source, Destination },
  );
  if (o.volumeMount) mounts.push({ Type: "volume", Name: "data", Destination: "/vol" });
  return {
    Id: m.containerId,
    State: { Status: "running", StartedAt: "2026-12-01T00:00:00Z" },
    Config: { Image: spec.image, Cmd: o.noReadLimit ? spec.command.filter((a) => !/readtimeout/i.test(a)) : spec.command, Labels: { "den.edge.root": m.label, "den.edge.org": "acme" } },
    Image: "sha256:abc",
    HostConfig: { PortBindings: Object.fromEntries(Object.entries(spec.ports).map(([k, v]) => [`${k}/tcp`, [{ HostPort: v }]])) },
    Mounts: mounts,
    NetworkSettings: { Networks: Object.fromEntries(spec.networks.map((n) => [n, {}])) },
  };
}

export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

export const mutating = (calls: string[][]): string[][] =>
  calls.filter(([cmd, sub]) => cmd !== "docker" || !["inspect", "version", "ps"].includes(sub!));
export { stackFile };
