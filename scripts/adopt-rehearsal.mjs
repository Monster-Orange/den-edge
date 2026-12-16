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

const HTTP = 18590;
const HTTPS = 18593;
const ORG = "rehearse";
const EDGE = `${ORG}-edge`;
const STACKS = [
  { stack: "shop", owner: "den1", host: "web.shop.rehearse.localhost", container: "rh-shop-web", net: "rh_shop" },
  { stack: "blog", owner: "den2", host: "web.blog.rehearse.localhost", container: "rh-blog-web", net: "rh_blog" },
];
const [SHOP, BLOG] = STACKS;
const EXTRA = "api.shop.rehearse.localhost";
const GHOST = { stack: "ghost", owner: "den3", host: "web.ghost.rehearse.localhost", container: "rh-ghost-web" };
const run = promisify(execFile);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-edge-rehearsal-"));
const folder = path.join(dir, "old", "edge");
const base = path.join(dir, "den-edge");
const settingsFile = path.join(dir, "config", "config.yml");
const logFile = process.env.CHECK_OUT || path.join(dir, "rehearsal.log");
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
  domain: "rehearse.localhost",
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
const stackYaml = (s) =>
  [
    "http:",
    "  routers:",
    `    stack-${s.stack}-web:`,
    `      rule: "Host(\`${s.host}\`)"`,
    `      service: stack-${s.stack}-web`,
    "      entryPoints: [websecure]",
    "      tls: {}",
    "  services:",
    `    stack-${s.stack}-web:`,
    "      loadBalancer:",
    `        servers: [{ url: "http://${s.container}:80" }]`,
    "",
  ].join("\n");
const routesOf = (s, hosts) => hosts.map((host) => ({ host, to: { container: s.container, port: 80, network: s.net } }));
const codeOf = async (run) => {
  try {
    await run();
    return "ok";
  } catch (e) {
    return e.code ?? String(e.message);
  }
};
const oldEdgeUp = () => {
  docker("compose", "-f", path.join(folder, "compose.yml"), "up", "-d");
  for (const s of STACKS) docker("network", "connect", s.net, EDGE);
  syncLive();
};

let server;
try {
  log(`rehearsal folder ${dir}`);
  for (const d of ["dynamic", "claims", "certs", "ca"]) fs.mkdirSync(path.join(folder, d), { recursive: true });
  const hosts = [...STACKS.map((s) => s.host), EXTRA, GHOST.host];
  const mk = sh("mkcert", ["-cert-file", path.join(folder, "certs", "edge.pem"), "-key-file", path.join(folder, "certs", "edge-key.pem"), "rehearse.localhost", ...hosts], {
    env: { CAROOT: ca },
  });
  if (mk.code !== 0) throw new Error(`mkcert: ${mk.err}`);
  fs.writeFileSync(path.join(folder, "compose.yml"), renderEdgeCompose(config, folder));
  fs.writeFileSync(
    path.join(folder, "dynamic", "000-den.yml"),
    "tls:\n  certificates:\n    - certFile: /etc/edge/certs/edge.pem\n      keyFile: /etc/edge/certs/edge-key.pem\n",
  );
  for (const s of STACKS) {
    fs.mkdirSync(path.join(dir, s.owner), { recursive: true });
    fs.writeFileSync(path.join(folder, "claims", `${s.stack}.json`), JSON.stringify({ id: s.owner, name: s.owner, root: path.join(dir, s.owner), edgeMarker: 1 }));
    fs.writeFileSync(path.join(folder, "dynamic", `stack-${s.stack}.yml`), stackYaml(s));
  }
  fs.writeFileSync(path.join(folder, "claims", "ghost.json"), JSON.stringify({ id: GHOST.owner, name: "gone", root: path.join(dir, "no-longer-here") }));
  fs.writeFileSync(path.join(folder, "dynamic", "stack-ghost.yml"), stackYaml(GHOST));

  docker("network", "create", EDGE);
  for (const s of STACKS) {
    docker("network", "create", s.net);
    docker("run", "-d", "--name", s.container, "--network", s.net, "traefik/whoami");
  }
  oldEdgeUp();
  const before = containerId();
  check("the old edge serves both stacks over HTTPS", (await serves(SHOP.host, "Hostname")) && (await serves(BLOG.host, "Hostname")));

  fs.copyFileSync(path.join(folder, "compose.yml"), path.join(dir, "compose.old.yml"));
  const result = await adopt({ folder, stateDir: base, settingsFile, exec: sh });
  log(`adopt -> ${JSON.stringify(result)}`);
  check("adopt keeps the container", containerId() === before);
  check("adopt names the claim of the Den that is gone, and only that one", JSON.stringify(result.dropped.map((d) => d.stack)) === JSON.stringify(["ghost"]));
  check("both stacks still answer after adopt", (await serves(SHOP.host, "Hostname")) && (await serves(BLOG.host, "Hostname")));

  server = await startServer({ stateDir: folder, settingsFile, version: "rehearsal", name: adoptedOrg(base) });
  const edge = connectEdge({ socket: path.join(folder, "api.sock") });
  check("the server starts no second container", !docker("ps", "-a", "--filter", "name=^den-edge$", "-q").out.trim());
  check("the server's first apply keeps the container", containerId() === before);
  check("both stacks answer after the server's first apply", (await serves(SHOP.host, "Hostname")) && (await serves(BLOG.host, "Hostname")));
  check("the dropped claim is not claimed", !(await edge.claims()).some((c) => c.host === GHOST.host));

  const tokens = {};
  for (const s of STACKS) {
    const put = await edge.putRoutes(s.owner, s.stack, routesOf(s, [s.host]));
    tokens[s.owner] = put.token;
    check(`${s.owner} gets its token when it first sends its own routes`, typeof put.token === "string" && put.token.length > 0);
  }
  check("another Den cannot take a host that an imported claim holds", (await codeOf(() => edge.putRoutes("den9", "x", routesOf(BLOG, [SHOP.host]), undefined))) === "name_taken");
  const again = await edge.putRoutes(BLOG.owner, BLOG.stack, routesOf(BLOG, [BLOG.host]), tokens[BLOG.owner]);
  check("a Den that restarts in the middle sends its routes again with its token", Array.isArray(again.urls));
  check("both stacks answer after the restart", (await serves(SHOP.host, "Hostname")) && (await serves(BLOG.host, "Hostname")));

  await edge.putRoutes(SHOP.owner, SHOP.stack, routesOf(SHOP, [SHOP.host, EXTRA]), tokens[SHOP.owner]);
  check("a route added after the takeover is served", await serves(EXTRA, "Hostname"));

  await edge.deleteRoutes(BLOG.owner, BLOG.stack, tokens[BLOG.owner]);
  fs.rmSync(path.join(folder, "dynamic", "stack-blog.yml"), { force: true });
  fs.rmSync(path.join(folder, "claims", "blog.json"), { force: true });
  check("a stack taken down stops being served", await stopsServing(BLOG.host, "Hostname"));
  check("the other stack and its added route still answer", (await serves(SHOP.host, "Hostname")) && (await serves(EXTRA, "Hostname")));

  const idAfterApply = containerId();
  await server.close();
  server = undefined;
  await undoAdopt({ stateDir: base, settingsFile });
  check("undo leaves the container it found", containerId() === idAfterApply);
  check("undo brings the dropped claim back", fs.existsSync(path.join(folder, "claims", "ghost.json")) && fs.existsSync(path.join(folder, "dynamic", "stack-ghost.yml")));
  oldEdgeUp();
  check("the old manager's next edge up keeps the same container", containerId() === idAfterApply);
  check("the stack that was left running still answers after undo", await serves(SHOP.host, "Hostname"));
  check("the stack that was taken down stays gone after undo", await stopsServing(BLOG.host, "Hostname"));
  check("undo put back the old compose file", fs.readFileSync(path.join(folder, "compose.yml"), "utf-8") === renderEdgeCompose(config, folder));
} catch (e) {
  log(`ERROR: ${e.stack || e.message}`);
  results.push({ name: "the rehearsal ran to its end", ok: false });
} finally {
  if (server) await server.close().catch(() => undefined);
  docker("logs", "--tail", "40", EDGE);
  proxyDown(folder, sh);
  for (const s of STACKS) {
    docker("rm", "-f", s.container);
    docker("network", "rm", s.net);
  }
  docker("network", "rm", EDGE);
  docker("volume", "rm", `${EDGE}-live`);
  const failed = results.filter((r) => !r.ok);
  log(failed.length ? `RESULT: fail: ${failed.map((r) => r.name).join("; ")}` : "RESULT: pass");
  if (failed.length) process.exitCode = 1;
  if (!logFile.startsWith(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
