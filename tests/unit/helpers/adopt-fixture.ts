import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Exec } from "../../../src/server/exec-type.js";

export interface Machine {
  accessLog: boolean;
  root: string;
  folder: string;
  stateDir: string;
  settingsFile: string;
  calls: string[][];
  exec: Exec;
  containerId: string;
  running: boolean;
}

const stackFile = (stack: string, container: string) => `http:
  routers:
    stack-${stack}-web:
      rule: Host(\`web.${stack}.acme.localhost\`)
      service: stack-${stack}-web
      entryPoints: [websecure]
      tls: {}
  services:
    stack-${stack}-web:
      loadBalancer:
        servers:
          - url: http://${container}:8080
`;

export function machine(over: { marker?: boolean; accessLog?: boolean } = {}): Machine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adopt-"));
  const folder = path.join(root, "acme", "edge");
  const m: Machine = {
    root,
    folder,
    stateDir: path.join(root, "den-edge"),
    settingsFile: path.join(root, "config", "config.yml"),
    accessLog: over.accessLog === true,
    calls: [],
    containerId: "c0ffee0000000000000000000000000000000000000000000000000000000001",
    running: true,
    exec: (cmd, args) => {
      m.calls.push([cmd, ...args]);
      if (cmd === "docker" && args[0] === "version") return { code: 0, out: "27.0", err: "" };
      if (cmd === "docker" && args[0] === "inspect" && args.at(-1) === "acme-edge") {
        if (!m.running) return { code: 1, out: "", err: "No such object" };
        return { code: 0, out: JSON.stringify([inspect(m)]), err: "" };
      }
      return { code: 1, out: "", err: "unexpected" };
    },
  };
  for (const d of ["dynamic", "claims", "certs", "ca"]) fs.mkdirSync(path.join(folder, d), { recursive: true });
  fs.writeFileSync(path.join(folder, "compose.yml"), "name: acme-edge\nservices:\n  edge:\n    container_name: acme-edge\n");
  fs.writeFileSync(path.join(folder, "dynamic", "000-den.yml"), "http:\n  routers: {}\n");
  fs.writeFileSync(path.join(folder, "dynamic", "stack-shop.yml"), stackFile("shop", "shop-web-1"));
  const owner = { id: "den1", name: "acme", root: "/srv/acme", ...(over.marker === false ? {} : { edgeMarker: 1 }) };
  fs.writeFileSync(path.join(folder, "claims", "shop.json"), JSON.stringify(owner));
  fs.writeFileSync(path.join(folder, "certs", "edge.pem"), "cert");
  return m;
}

const inspect = (m: Machine) => ({
  Id: m.containerId,
  State: { Status: "running", StartedAt: "2026-12-01T00:00:00Z" },
  Config: {
    Image: "traefik:v3.7.17",
    Cmd: ["--providers.file.directory=/etc/edge/dynamic"],
    Labels: { "den.edge.root": m.folder, "den.edge.org": "acme" },
  },
  Image: "sha256:abc",
  HostConfig: { PortBindings: { "80/tcp": [{ HostPort: "80" }], "443/tcp": [{ HostPort: "443" }] } },
  Mounts: m.accessLog ? [{ Type: "bind", Source: `${m.folder}/access`, Destination: "/var/log/edge" }] : [],
  NetworkSettings: { Networks: { "acme-edge": {} } },
});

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
  calls.filter(([cmd, sub]) => cmd !== "docker" || !["inspect", "version"].includes(sub!));
export { stackFile };
