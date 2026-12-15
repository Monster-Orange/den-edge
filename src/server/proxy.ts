import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { EdgeError } from "../api/errors.js";
import { EDGE_LIVE_DIR, EDGE_ROOT_LABEL, edgeNames, renderEdgeCompose } from "../edge/render.js";
import type { EdgeConfig } from "../edge/types.js";
import { writeFileAtomic } from "../shared/atomic-write.js";
import type { Exec } from "./exec-type.js";
import { INCLUDE_PREFIX } from "./sources.js";

export const ROUTES_FILE = "routes.yml";

const COPY = [
  "set -e",
  `[ -d ${EDGE_LIVE_DIR} ]`,
  "in=$(mktemp -d /tmp/den-route-files.XXXXXX)",
  "trap 'rm -rf \"$in\"' EXIT",
  'tar -x -C "$in"',
  `[ -f "$in/${ROUTES_FILE}" ]`,
  `for f in "$in"/*.yml; do b=$(basename "$f"); cp "$f" ${EDGE_LIVE_DIR}/"$b".tmp; mv ${EDGE_LIVE_DIR}/"$b".tmp ${EDGE_LIVE_DIR}/"$b"; done`,
  `rm -f ${EDGE_LIVE_DIR}/000-den.yml ${EDGE_LIVE_DIR}/edge.yml ${EDGE_LIVE_DIR}/stack-*.yml`,
  `for f in ${EDGE_LIVE_DIR}/${INCLUDE_PREFIX}*.yml; do [ -e "$f" ] || continue; [ -e "$in/$(basename "$f")" ] || rm -f "$f"; done`,
].join("\n");

export interface ProxyInput {
  config: EdgeConfig;
  stateDir: string;
  routes: string;
  extra?: { name: string; text: string }[];
  keep?: string[];
  networks: string[];
  recreate: boolean;
  exec: Exec;
}

export function applyProxy(input: ProxyInput): void {
  const { config, stateDir, exec } = input;
  const names = edgeNames(config.org);
  const down = new EdgeError("docker_down");
  const docker = (args: string[], opts: { input?: Buffer } = {}) => {
    try {
      return exec("docker", args, { timeout: 120_000, ...opts });
    } catch (e) {
      console.error(e);
      throw down;
    }
  };
  const must = (args: string[], opts: { input?: Buffer } = {}): void => {
    const r = docker(args, opts);
    if (r.code !== 0) {
      console.error(`docker ${args[0]}: ${r.err || r.out}`);
      throw down;
    }
  };

  must(["version", "--format", "{{.Server.Version}}"]);
  const owner = docker([
    "inspect",
    "--type",
    "container",
    "-f",
    `{{index .Config.Labels "${EDGE_ROOT_LABEL}"}}`,
    names.container,
  ]);
  if (owner.code === 0 && owner.out !== stateDir)
    throw new EdgeError("name_taken", { host: names.container, owner: owner.out });

  for (const network of [...new Set([...config.networks, ...(config.dockerLabels ? [config.dockerLabels.network] : [])])])
    if (docker(["network", "inspect", network]).code !== 0) {
      console.error(`network_missing: the Docker network ${network} does not exist (named in networks or docker_labels)`);
      throw new EdgeError("network_missing", { host: network });
    }

  const dynamic = path.join(stateDir, "dynamic");
  writeFileAtomic(path.join(dynamic, ROUTES_FILE), input.routes, { mode: 0o600 });
  const extra = input.extra ?? [];
  const keep = input.keep ?? [];
  const kept = (name: string): boolean => keep.some((k) => name.startsWith(k));
  for (const old of fs.readdirSync(dynamic))
    if (old.startsWith(INCLUDE_PREFIX) && !extra.some((x) => x.name === old) && !kept(old)) fs.rmSync(path.join(dynamic, old));
  const keptNames = fs.readdirSync(dynamic).filter((n) => n.startsWith(INCLUDE_PREFIX) && kept(n) && !extra.some((x) => x.name === n));
  for (const { name, text } of extra) writeFileAtomic(path.join(dynamic, name), text, { mode: 0o600 });
  const compose = path.join(stateDir, "compose.yml");
  const applied = path.join(stateDir, "compose.applied.yml");
  const rendered = renderEdgeCompose(config, stateDir);
  writeFileAtomic(compose, rendered, { mode: 0o600 });
  const unchanged = fs.existsSync(applied) && fs.readFileSync(applied, "utf-8") === rendered;

  const state = docker(["inspect", "--type", "container", "-f", "{{.State.Running}}", names.container]);
  if (input.recreate || !unchanged || state.code !== 0 || state.out !== "true") {
    if (docker(["network", "inspect", names.network]).code !== 0) must(["network", "create", names.network]);
    for (const dir of ["certs", "dynamic"]) fs.mkdirSync(path.join(stateDir, dir), { recursive: true });
    must(["compose", "-f", compose, "up", "-d", "--remove-orphans"]);
    writeFileAtomic(applied, rendered, { mode: 0o600 });
  }
  for (const network of input.networks) {
    const joined = docker(["network", "connect", network, names.container]);
    if (joined.code !== 0 && !/already exists/i.test(joined.err))
      console.error(`docker network connect ${network}: ${joined.err}`);
  }
  const tar = spawnSync("tar", ["-cf", "-", "-C", dynamic, ROUTES_FILE, ...extra.map((x) => x.name), ...keptNames], {
    maxBuffer: 64 * 1024 * 1024,
  });
  if (tar.status !== 0) throw new Error(`tar: ${String(tar.stderr).trim()}`);
  must(["exec", "-i", names.container, "sh", "-c", COPY], { input: tar.stdout });
}

export function proxyDown(stateDir: string, exec: Exec): void {
  const compose = path.join(stateDir, "compose.yml");
  if (fs.existsSync(compose)) exec("docker", ["compose", "-f", compose, "down"], { timeout: 120_000 });
}
