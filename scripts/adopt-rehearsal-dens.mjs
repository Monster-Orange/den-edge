import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { connectEdge } from "../dist/client/client.js";
import { sh } from "../dist/edge/exec.js";

const DEN = process.env.DEN_BUILD;
if (!DEN) throw new Error("set DEN_BUILD to a built Den checkout");
const REF = process.env.DEN_REF || "unknown";
const DRY_RUN = process.env.DRY_RUN === "1";

const HTTPS = 18593;
const ORG = "rehearse";
const EDGE = `${ORG}-edge`;
const DOMAIN = "rehearse.localhost";
const SHOP = `web.shop.${DOMAIN}`;
const BLOG = `web.blog.${DOMAIN}`;
const EXTRA = `api.shop.${DOMAIN}`;
const GHOST = `web.ghost.${DOMAIN}`;
const APP = "Hostname";

const cli = path.resolve("dist/cli.js");
const run = promisify(execFile);
const dir = fs.mkdtempSync("/tmp/rh-");
const home = path.join(dir, "home");
const folder = path.join(dir, "edge");
const logFile = process.env.CHECK_OUT || path.join(dir, "rehearsal.log");
const ca = path.join(folder, "ca", "rootCA.pem");

const log = (line) => {
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` (${detail})` : ""}`);
};
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const docker = (...args) => {
  const r = sh("docker", args);
  log(`$ docker ${args.join(" ")}\n${r.out}${r.err}`);
  return r;
};
const containerId = () => sh("docker", ["inspect", "-f", "{{.Id}}", EDGE]).out.trim();

const base = { PATH: process.env.PATH, HOME: home };
const command = (label, file, args, cwd, env) => {
  const r = spawnSync(file, args, { cwd, env, encoding: "utf-8", timeout: 300_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  log(`$ [${label}] ${args.join(" ")} -> ${r.status}\n${out}`);
  return { code: r.status, out };
};

const config = (n, stacks) => `brand: { name: den${n} }
secrets: { provider: none }
repos_root: ../repos
web: { port: ${17800 + n} }
edge:
  org: ${ORG}
  domain: ${DOMAIN}
  state_dir: ${folder}
  http_port: 18590
  https_port: ${HTTPS}
  tls: { strategy: mkcert }
${n === 2 ? "  managed: false\n" : ""}stacks:
${stacks}`;
const stackEntry = (name, routes) => `  ${name}:
    repo: ${name}
    routes: { ${routes} }
`;

const makeDen = (n, stack) => {
  const root = path.join(dir, `den${n}`);
  const env = {
    ...base,
    DEN_ROOT: root,
    DEN_HOME: path.join(dir, `state${n}`),
    DEN_NO_OPEN: "1",
    DEN_CLI_LINK: "off",
    DEN_GATE_VMS: "0",
    DEN_OUTBOX_SOCKET_ROUTE: "off",
  };
  write(path.join(root, "den.yml"), "product: { name: den }\n");
  const set = (routes) => write(path.join(root, "config", "den.yml"), config(n, stackEntry(stack, routes)));
  set('web: "web:80"');
  return {
    n,
    env,
    set,
    run: (...args) => command(`den${n}`, path.join(DEN, "bin", "den"), args, root, env),
    edgeOff: () => write(path.join(root, "config", "local", "user.yml"), "edge: { server: off }\n"),
    token: () => path.join(env.DEN_HOME, "edge-lease", "token"),
  };
};

const makeRepo = (name) => {
  const repo = path.join(dir, "repos", name);
  write(path.join(repo, "docker-compose.yml"), "services:\n  web:\n    image: traefik/whoami\n");
  const git = (...a) =>
    command("git", "git", ["-c", "user.name=rehearsal", "-c", "user.email=rehearsal@invalid", ...a], repo, base);
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "rehearsal");
};

const answer = async (host) => {
  try {
    const { stdout } = await run("curl", [
      "-sS",
      "--max-time",
      "5",
      "--cacert",
      ca,
      "--resolve",
      `${host}:${HTTPS}:127.0.0.1`,
      `https://${host}:${HTTPS}/`,
    ]);
    return stdout;
  } catch (e) {
    return `error: ${String(e.stderr || e.message).trim()}`;
  }
};
const until = async (host, want, tries) => {
  let last = "";
  for (let i = 0; i < tries; i++) {
    last = await answer(host);
    if (last.includes(APP) === want) return true;
    await sleep(1000);
  }
  log(`last answer from ${host}: ${last.slice(0, 120)}`);
  return false;
};
const serves = async (...hosts) => {
  let ok = true;
  for (const host of hosts) ok = (await until(host, true, 30)) && ok;
  return ok;
};
const stopsServing = (host) => until(host, false, 30);

const WATCHED = ["compose.yml", "dynamic", "claims", "certs"];
const snapshot = () => {
  const files = new Map();
  const walk = (rel) => {
    const full = path.join(folder, rel);
    if (!fs.existsSync(full)) return;
    if (fs.statSync(full).isDirectory()) {
      for (const name of fs.readdirSync(full)) walk(path.join(rel, name));
    } else files.set(rel, fs.readFileSync(full));
  };
  WATCHED.forEach(walk);
  return files;
};
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 12);
const changes = (before, after) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((f) => !before.has(f) || !after.has(f) || sha(before.get(f)) !== sha(after.get(f)))
    .sort();
const restore = (before, changed) => {
  for (const f of changed) {
    const full = path.join(folder, f);
    if (before.has(f)) write(full, before.get(f));
    else fs.rmSync(full, { force: true });
  }
};

const edgeCli = (...args) => command("den-edge", process.execPath, [cli, ...args], process.cwd(), base);
let server;
const serverStart = async () => {
  const out = fs.openSync(path.join(dir, "serve.log"), "a");
  server = spawn(process.execPath, [cli, "serve"], { env: base, stdio: ["ignore", out, out] });
  const socket = path.join(folder, "api.sock");
  for (let i = 0; i < 60 && !fs.existsSync(socket); i++) await sleep(500);
  if (!fs.existsSync(socket)) throw new Error("the den-edge server did not open its socket");
  return connectEdge({ socket });
};
const serverStop = async () => {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((done) => server.once("exit", done));
  server.kill("SIGTERM");
  await gone;
};
const codeOf = async (call) => {
  try {
    await call();
    return "ok";
  } catch (e) {
    return e.code ?? String(e.message);
  }
};

const dens = [];
try {
  if (DRY_RUN) log("DRY RUN: this run does not count. It looks for script bugs.");
  log(`Den under test: ${REF}`);
  log(`rehearsal folder ${dir}`);
  fs.mkdirSync(home, { recursive: true });
  makeRepo("shop");
  makeRepo("blog");
  const one = makeDen(1, "shop");
  const two = makeDen(2, "blog");
  dens.push(one, two);

  one.run("edge", "up");
  one.run("stack", "up", "shop");
  two.run("stack", "up", "blog");
  one.run("web", "up", "--no-open");
  two.run("web", "up", "--no-open");
  if (!(await serves(SHOP, BLOG))) throw new Error("the old edge does not serve both stacks");
  check("the old edge serves both Dens' stacks over HTTPS", true);
  const before = containerId();

  write(
    path.join(folder, "claims", "ghost.json"),
    JSON.stringify({ id: "den3", name: "gone", root: path.join(dir, "no-longer-here") }),
  );
  write(
    path.join(folder, "dynamic", "stack-ghost.yml"),
    `http:
  routers:
    stack-ghost-web:
      rule: "Host(\`${GHOST}\`)"
      service: stack-ghost-web
      entryPoints: [websecure]
      tls: {}
  services:
    stack-ghost-web:
      loadBalancer:
        servers: [{ url: "http://rh-ghost-web:80" }]
`,
  );

  for (const [file, text] of snapshot()) {
    if (file.startsWith("claims/") || file.startsWith("dynamic/stack-")) log(`--- ${file}\n${text}`);
  }
  let adopted = edgeCli("adopt", fs.realpathSync(folder));
  check("adopt takes over the folder as the Dens wrote it", adopted.code === 0, adopted.out.trim().slice(0, 200));
  if (adopted.code !== 0 && DRY_RUN) {
    log("DRY RUN ONLY: naming each claim after its route file, to find script bugs further on");
    for (const stack of ["shop", "blog"]) {
      const claim = path.join(folder, "claims", `${stack}.json`);
      if (fs.existsSync(claim)) fs.copyFileSync(claim, path.join(folder, "claims", `${stack}-main.json`));
    }
    adopted = edgeCli("adopt", fs.realpathSync(folder));
  }
  if (DRY_RUN && adopted.out.includes("den_too_old")) {
    log("DRY RUN ONLY: adding the marker a Den with PR 3050 writes (edgeMarker: 1), to find script bugs further on");
    for (const [file, text] of snapshot()) {
      const full = path.join(folder, file);
      const mark = (json) => JSON.stringify({ ...JSON.parse(json), edgeMarker: 1 });
      if (file.startsWith("claims/") && file !== "claims/ghost.json") write(full, mark(text.toString()));
      const [first, ...rest] = text.toString().split("\n");
      if (file.startsWith("dynamic/") && first.startsWith("# den-claim: "))
        write(full, ["# den-claim: " + mark(first.slice("# den-claim: ".length)), ...rest].join("\n"));
    }
    adopted = edgeCli("adopt", fs.realpathSync(folder));
  }
  if (adopted.code !== 0) throw new Error("adopt failed");
  check("adopt keeps the container", containerId() === before);
  check("adopt names the claim of the Den that is gone", adopted.out.includes("ghost"));
  check("both stacks still answer after adopt", await serves(SHOP, BLOG));

  const left = snapshot();
  one.set(`web: "web:80", api: "web:80"`);
  const refused = one.run("stack", "up", "shop");
  one.run("web", "restart", "--no-open");
  two.run("web", "restart", "--no-open");
  await sleep(20_000);
  const written = changes(left, snapshot());
  check("Den refuses to change a stack while no den-edge server runs", refused.code !== 0);
  check(
    "Den writes nothing into the adopted folder",
    written.length === 0,
    written.length ? `Den changed: ${written.join(", ")}; expected on a Den without PR 3050` : "",
  );
  restore(left, written);
  one.set('web: "web:80"');

  let edge = await serverStart();
  check("the server starts no second container", !docker("ps", "-a", "--filter", "name=^den-edge$", "-q").out.trim());
  check("the server's first apply keeps the container", containerId() === before);
  check("both stacks answer after the server's first apply", await serves(SHOP, BLOG));
  check("the dropped claim is not claimed", !(await edge.claims()).some((c) => c.host === GHOST));

  for (const den of dens) {
    den.run("web", "restart", "--no-open");
    check(`den${den.n} gets its token from the server`, fs.existsSync(den.token()));
  }
  check("den1 sends its routes", one.run("stack", "up", "shop").code === 0);
  check("den2 sends its routes", two.run("stack", "up", "blog").code === 0);
  check("both stacks answer after both Dens sent their routes", await serves(SHOP, BLOG));
  const taken = await codeOf(() =>
    edge.putRoutes("den9", "x", [{ host: SHOP, to: { container: "x", port: 80, network: "x" } }], undefined),
  );
  check("another owner cannot take a held host", taken === "name_taken", taken);

  two.run("web", "restart", "--no-open");
  check("a Den that restarts sends its routes again", two.run("stack", "up", "blog").code === 0);
  check("both stacks answer after the restart", await serves(SHOP, BLOG));

  one.set(`web: "web:80", api: "web:80"`);
  check("den1 sends the added route", one.run("stack", "up", "shop").code === 0);
  check("a route added after the takeover is served", await serves(EXTRA));

  check("den2 takes its stack down", two.run("stack", "down", "blog").code === 0);
  check("a stack taken down stops being served", await stopsServing(BLOG));
  check("the other stack and its added route still answer", await serves(SHOP, EXTRA));

  const applied = containerId();
  await serverStop();
  const undone = edgeCli("adopt", "--undo");
  check("undo runs", undone.code === 0);
  check("undo leaves the container it found", containerId() === applied);
  check(
    "undo brings the dropped claim back",
    fs.existsSync(path.join(folder, "claims", "ghost.json")) &&
      fs.existsSync(path.join(folder, "dynamic", "stack-ghost.yml")),
  );
  one.edgeOff();
  two.edgeOff();
  log("after undo both Dens have edge.server: off, so their stacks use the old edge again");
  check("the old manager's next edge up runs", one.run("edge", "up").code === 0);
  check("the old manager's next edge up keeps the same container", containerId() === applied);
  one.run("web", "restart", "--no-open");
  check("the stack left running answers after undo, with its added route", await serves(SHOP, EXTRA));
  check("the stack that was taken down stays gone after undo", await stopsServing(BLOG));
} catch (e) {
  log(`ERROR: ${e.stack || e.message}`);
  results.push({ name: "the rehearsal ran to its end", ok: false });
} finally {
  await serverStop().catch(() => undefined);
  const serveLog = path.join(dir, "serve.log");
  if (fs.existsSync(serveLog)) log(`--- den-edge server\n${fs.readFileSync(serveLog, "utf-8")}`);
  docker("ps", "-a", "--format", "{{.Names}} {{.Status}}");
  docker("logs", "--tail", "40", EDGE);
  for (const den of dens) {
    den.run("web", "down");
    den.run("stack", "down", den.n === 1 ? "shop" : "blog");
  }
  docker("rm", "-f", "shop-main-web-1", "blog-main-web-1", EDGE);
  docker("network", "rm", "shop-main_default", "blog-main_default", EDGE);
  docker("volume", "rm", `${EDGE}-live`);
  const failed = results.filter((r) => !r.ok);
  log(failed.length ? `RESULT: fail: ${failed.map((r) => r.name).join("; ")}` : "RESULT: pass");
  if (DRY_RUN) log("DRY RUN: this result does not count.");
  if (failed.length) process.exitCode = 1;
}
