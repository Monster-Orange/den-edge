import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { adopt, adoptedOrg, undoAdopt } from "../dist/adopt/adopt.js";
import { adminToken } from "../dist/api/state.js";
import { connectEdge } from "../dist/client/client.js";
import { sh } from "../dist/edge/exec.js";
import { renderEdgeCompose } from "../dist/edge/render.js";
import { proxyDown } from "../dist/server/proxy.js";
import { startServer } from "../dist/server/serve.js";

const HTTP = 18490;
const HTTPS = 18493;
const ORG = "trial";
const EDGE = `${ORG}-edge`;
const STACK_NET = "trial_shop";
const STACK_CONTAINER = "trial-shop-web";
const HOST = "web.shop.trial.localhost";
const run = promisify(execFile);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-edge-trial-"));
const folder = path.join(dir, "old", "edge");
const base = path.join(dir, "den-edge");
const settingsFile = path.join(dir, "config", "config.yml");
const logFile = process.env.CHECK_OUT || path.join(dir, "trial.log");
const ca = path.join(folder, "ca");

const log = (line) => {
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};
const docker = (...args) => {
  const r = sh("docker", args);
  log(`$ docker ${args.join(" ")}\n${r.out}${r.err}`);
  return r;
};
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` (${detail})` : ""}`);
};
const containerId = () => sh("docker", ["inspect", "-f", "{{.Id}}", EDGE]).out.trim();

const answer = async (host) => {
  try {
    const { stdout } = await run("curl", [
      "-sS",
      "--max-time",
      "5",
      "--cacert",
      path.join(ca, "rootCA.pem"),
      "--resolve",
      `${host}:${HTTPS}:127.0.0.1`,
      `https://${host}:${HTTPS}/`,
    ]);
    return stdout;
  } catch (e) {
    return `error: ${String(e.stderr || e.message).trim()}`;
  }
};
const stopsServing = async (host, text, tries = 20) => {
  for (let i = 0; i < tries; i++) {
    if (!(await answer(host)).includes(text)) return true;
    await sleep(1000);
  }
  return false;
};
const serves = async (host, text, tries = 15) => {
  let last = "";
  for (let i = 0; i < tries; i++) {
    last = await answer(host);
    if (last.includes(text)) return true;
    await sleep(1000);
  }
  log(`last answer from ${host}: ${last.slice(0, 120)}`);
  return false;
};

const config = {
  org: ORG,
  domain: "trial.localhost",
  aliases: [],
  image: "traefik:v3.7.17",
  workspaces: [],
  routes: {},
  ports: { http: HTTP, https: HTTPS },
  stateDir: folder,
  tls: { strategy: "mkcert", ca: null },
  tlsFrom: "explicit",
  httpsRedirect: true,
  dockerLabels: null,
  include: null,
  mounts: {},
  networks: [],
  args: [],
};

const syncLive = () => {
  const tar = spawnSync("tar", ["-cf", "-", "-C", path.join(folder, "dynamic"), "."], { maxBuffer: 64 * 1024 * 1024 });
  const r = sh("docker", ["exec", "-i", EDGE, "sh", "-c", "tar -x -C /etc/edge/live"], { input: tar.stdout });
  if (r.code !== 0) throw new Error(`could not copy the old route files: ${r.err}`);
};

let server;
try {
  log(`trial folder ${dir}`);
  for (const d of ["dynamic", "claims", "certs", "ca"]) fs.mkdirSync(path.join(folder, d), { recursive: true });
  const mk = sh("mkcert", ["-cert-file", path.join(folder, "certs", "edge.pem"), "-key-file", path.join(folder, "certs", "edge-key.pem"), "trial.localhost", "*.trial.localhost", HOST], {
    env: { CAROOT: ca },
  });
  if (mk.code !== 0) throw new Error(`mkcert: ${mk.err}`);
  fs.writeFileSync(path.join(folder, "compose.yml"), renderEdgeCompose(config, folder));
  fs.writeFileSync(
    path.join(folder, "dynamic", "000-den.yml"),
    "tls:\n  certificates:\n    - certFile: /etc/edge/certs/edge.pem\n      keyFile: /etc/edge/certs/edge-key.pem\n",
  );
  const owner = { id: "oldden", name: "old", root: path.join(dir, "old"), edgeMarker: 1 };
  fs.writeFileSync(path.join(folder, "claims", "shop.json"), JSON.stringify(owner));
  fs.writeFileSync(
    path.join(folder, "dynamic", "stack-shop.yml"),
    [
      "http:",
      "  routers:",
      "    stack-shop-web:",
      `      rule: "Host(\`${HOST}\`)"`,
      "      service: stack-shop-web",
      "      entryPoints: [websecure]",
      "      tls: {}",
      "  services:",
      "    stack-shop-web:",
      "      loadBalancer:",
      `        servers: [{ url: "http://${STACK_CONTAINER}:80" }]`,
      "",
    ].join("\n"),
  );

  docker("network", "create", EDGE);
  docker("network", "create", STACK_NET);
  docker("run", "-d", "--name", STACK_CONTAINER, "--network", STACK_NET, "traefik/whoami");
  docker("compose", "-f", path.join(folder, "compose.yml"), "up", "-d");
  docker("network", "connect", STACK_NET, EDGE);
  syncLive();
  const before = containerId();
  check("the old edge serves the stack over HTTPS", await serves(HOST, "Hostname"));

  fs.copyFileSync(path.join(folder, "compose.yml"), path.join(dir, "compose.old.yml"));
  const result = await adopt({ folder, stateDir: base, settingsFile, exec: sh });
  log(`adopt -> ${JSON.stringify(result)}`);
  check("adopt keeps the container", containerId() === before);
  check("the old edge still serves after adopt", await serves(HOST, "Hostname"));

  server = await startServer({ stateDir: folder, settingsFile, version: "trial", name: adoptedOrg(base) });
  const edge = connectEdge({ socket: path.join(folder, "api.sock") });
  log(`server status ${JSON.stringify(await edge.status())}`);
  check("the server starts no second container", !docker("ps", "-a", "--filter", "name=^den-edge$", "-q").out.trim());
  check("the server's first apply keeps the container", containerId() === before, `${before.slice(0, 12)} -> ${containerId().slice(0, 12)}`);
  const diff = spawnSync("diff", ["-u", path.join(dir, "compose.old.yml"), path.join(folder, "compose.yml")], { encoding: "utf-8" });
  log(`compose.yml before and after the server's first apply:\n${diff.stdout}`);
  check("the adopted address answers after the server's first apply", await serves(HOST, "Hostname"));
  check("the stack's network is not a fixed setting of the edge", !fs.readFileSync(path.join(folder, "compose.yml"), "utf-8").includes(`${STACK_NET}:\n    external`));

  if (process.env.TRIAL_BREAK !== "release") await edge.releaseClaim(HOST, adminToken(folder));
  await server.refresh();
  check("a released route stops being served", await stopsServing(HOST, "Hostname"));

  const idAfterApply = containerId();
  await server.close();
  server = undefined;
  await undoAdopt({ stateDir: base, settingsFile });
  check("undo leaves the container it found", containerId() === idAfterApply);
  docker("exec", EDGE, "ls", "/etc/edge/live");
  docker("compose", "-f", path.join(folder, "compose.yml"), "up", "-d");
  docker("network", "connect", STACK_NET, EDGE);
  syncLive();
  check("the old manager's next edge up brings the old edge back on the same container", containerId() === idAfterApply && (await serves(HOST, "Hostname")));
  check("undo put back the old compose file", fs.readFileSync(path.join(folder, "compose.yml"), "utf-8") === renderEdgeCompose(config, folder));
} catch (e) {
  log(`ERROR: ${e.stack || e.message}`);
  results.push({ name: "the trial ran to its end", ok: false });
} finally {
  if (server) await server.close().catch(() => undefined);
  docker("logs", "--tail", "40", EDGE);
  proxyDown(folder, sh);
  docker("rm", "-f", STACK_CONTAINER);
  docker("network", "rm", STACK_NET);
  docker("network", "rm", EDGE);
  docker("volume", "rm", `${EDGE}-live`);
  const failed = results.filter((r) => !r.ok);
  log(failed.length ? `RESULT: fail: ${failed.map((r) => r.name).join("; ")}` : "RESULT: pass");
  if (failed.length) process.exitCode = 1;
  if (!logFile.startsWith(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
