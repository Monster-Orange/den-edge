import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as https from "node:https";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const DEN = path.resolve(process.env.DEN_CHECKOUT);
const EDGE_REPO = path.resolve(import.meta.dirname, "..");
const SKIP_OFF = process.env.TRIAL_SKIP_OFF === "1";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "u-"));
const home = os.homedir();
const logFile = process.env.CHECK_OUT || path.join(dir, "trial.log");

const log = (line) => {
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};

class StepFailed extends Error {}
let step = "setup";
const begin = (name) => {
  step = name;
  log(`\n=== STEP: ${name}`);
};
const check = (name, ok, detail = "") => {
  log(`${ok ? "PASS" : "FAIL"}: ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) throw new StepFailed(name);
};

const den = (name, org, ports, webPort, stack) => ({
  name,
  org,
  ports,
  webPort,
  stack,
  root: path.join(dir, name, "den"),
  repo: path.join(dir, name, stack),
  state: path.join(dir, name, "state"),
  edge: path.join(home, ".local", "share", org, "edge"),
});
const A = den("a", "dena", { http: 18080, https: 18443 }, 4811, "shop");
const B = den("b", "denb", { http: 19080, https: 19443 }, 4911, "blog");

const envOf = (d) => ({ ...process.env, DEN_ROOT: d.root, DEN_HOME: d.state });

const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf-8", timeout: 240_000, ...opts });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  log(`$ ${cmd} ${args.join(" ")}  -> ${r.status}\n${out.slice(-2500)}`);
  return { code: r.status, out, stdout: r.stdout ?? "" };
};
const run = (d, ...args) => sh(path.join(DEN, "bin", "den"), args, { env: envOf(d), cwd: d.root });
const must = (d, ...args) => {
  const r = run(d, ...args);
  check(`${d.name}: den ${args.join(" ")}`, r.code === 0);
  return r;
};
const denEdge = (...args) => {
  const r = sh(process.execPath, [path.join(EDGE_REPO, "dist", "cli.js"), ...args]);
  check(`den-edge ${args.join(" ")}`, r.code === 0);
  return r;
};

function write(d) {
  for (const p of [path.join(d.root, "config", "local"), d.repo, d.state]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(d.root, "den.yml"), "{}\n");
  fs.writeFileSync(
    path.join(d.root, "config", "den.yml"),
    [
      `edge: { org: ${d.org}, domain: ${d.org}.localhost, http_port: ${d.ports.http}, https_port: ${d.ports.https} }`,
      `web: { port: ${d.webPort} }`,
      "stacks:",
      `  ${d.stack}: { repo: ${d.stack}, routes: { app: "web:80" } }`,
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(d.repo, "docker-compose.yml"), "services:\n  web:\n    image: traefik/whoami\n");
  sh("git", ["init", "-q", d.repo]);
}

const leaseOf = (d) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(d.state, "edge-lease.json"), "utf-8"));
  } catch {
    return null;
  }
};

const request = (url, { method = "GET", headers = {}, body } = {}) =>
  new Promise((resolve) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        host: "127.0.0.1",
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        servername: u.hostname,
        method,
        rejectUnauthorized: false,
        timeout: 10_000,
        headers: { host: u.host, "sec-fetch-site": "same-origin", ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ status: 0, headers: {}, text: e.message, json: null }));
    req.end(body);
  });

const poll = async (fn, ok, tries = 30) => {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await sleep(2000);
  }
  return last;
};

const cookieOf = (res) =>
  []
    .concat(res.headers["set-cookie"] ?? [])
    .map((c) => c.split(";")[0])
    .find((c) => /den_session_\d+=/.test(c));

const session = (url, cookie) => request(`${url}/api/session`, { headers: cookie ? { cookie } : {} });

async function loopbackSignIn(d, port) {
  const { readWebSecret } = await import(pathToFileURL(path.join(DEN, "src", "sign-in", "web-secret.ts")));
  const { mintClaimCode, claimLink } = await import(pathToFileURL(path.join(DEN, "src", "sign-in", "claim-code.ts")));
  const origin = `http://127.0.0.1:${port}`;
  const r = await poll(
    () => request(claimLink(origin, mintClaimCode(readWebSecret(d.state)))),
    (x) => x.status === 303,
    10,
  );
  check(`${d.name}: a person signs in on this machine`, r.status === 303, `${r.status} ${r.text.slice(0, 200)}`);
  const key = /#[^=]+=(.+)$/.exec(r.headers.location ?? "")?.[1];
  check(`${d.name}: the sign-in hands this browser its approve key`, !!key);
  d.approveKey = decodeURIComponent(key);
  return cookieOf(r);
}

const onPort = (cookie, port) => `den_session_${port}=${cookie.split("=")[1]}`;

const hostsOf = new Map();
const edgeUrl = (d) => `https://${hostsOf.get(d)}:${d.shownPort}`;

async function edgeSignIn(d, local, port) {
  const url = edgeUrl(d);
  const made = await poll(
    () => request(`${url}/api/signin/code`, { method: "POST", headers: { origin: url } }),
    (x) => x.json?.ok === true,
  );
  check(`${d.name}: a browser asks through the edge to be let in`, made.json?.ok === true, `${made.status} ${made.text.slice(0, 200)}`);
  const origin = `http://127.0.0.1:${port}`;
  const me = await session(origin, local);
  const approved = await request(`${origin}/api/web/approve`, {
    method: "POST",
    headers: { cookie: local, origin, "x-den-csrf": me.json?.csrf ?? "", "x-den-approve-key": d.approveKey, "content-type": "application/json" },
    body: JSON.stringify({ code: made.json.code }),
  });
  check(`${d.name}: the signed-in person approves it`, approved.json?.ok === true, `${approved.status} ${approved.text.slice(0, 200)}`);
  const got = await request(`${url}/api/signin/code/${made.json.id}`);
  const cookie = cookieOf(got);
  check(`${d.name}: the browser gets a session through the edge`, !!cookie, `${got.status} ${got.text.slice(0, 200)}`);
  log(`cookie name: ${cookie.split("=")[0]}`);
  check(`${d.name}: the edge is believed (the cookie is Secure)`, cookie.startsWith("__Host-"), cookie.split("=")[0]);
  const after = await session(url, cookie);
  check(`${d.name}: that session is signed in through the edge`, after.json?.signedIn === true, `${after.status} ${after.text.slice(0, 200)}`);
  return cookie;
}

// Not --json: it answers ok:false when the lease moves the port (Monster-Orange/den#3405).
function webUp(d, action) {
  must(d, "web", action, "--no-open");
  return JSON.parse(fs.readFileSync(path.join(d.state, "web.json"), "utf-8")).port;
}

async function stackServes(d, port) {
  const host = `app.${d.stack}.${d.org}.localhost`;
  const r = await poll(
    () => request(`https://${host}:${port}/`),
    (x) => x.status === 200 && x.text.includes("Hostname"),
  );
  check(`${d.name}: ${host} answers on ${port}`, r.status === 200 && r.text.includes("Hostname"), `${r.status} ${r.text.slice(0, 120)}`);
}

async function main() {
  log(`trial folder ${dir}; skip edge.server off: ${SKIP_OFF}`);
  const before = new Map();

  begin("two Dens, each with its own edge and one stack");
  for (const d of [A, B]) {
    write(d);
    must(d, "edge", "up");
    d.port = webUp(d, "up");
    must(d, "stack", "up", d.stack);
    d.shownPort = d.ports.https;
    await stackServes(d, d.ports.https);
    d.local = await loopbackSignIn(d, d.port);
    hostsOf.set(d, `${d.org}.localhost`);
  }

  begin("den-edge takes over A and imports B");
  denEdge("adopt", A.edge);
  denEdge("import", B.edge);
  must(B, "edge", "down");
  denEdge("up");

  begin("both Dens register with den-edge (web restart)");
  const holder = http.createServer((_, res) => res.end("busy"));
  A.leased = webUp(A, "restart");
  must(B, "web", "down");
  await new Promise((resolve) => holder.listen(B.webPort, "127.0.0.1", resolve));
  B.leased = webUp(B, "up");
  holder.close();
  holder.closeAllConnections();
  for (const d of [A, B]) {
    const lease = leaseOf(d);
    check(`${d.name}: holds a lease`, !!lease, JSON.stringify(lease));
    hostsOf.set(d, new URL(lease.urls[0]).hostname);
    d.shownPort = A.ports.https;
    log(`${d.name}: web.port ${d.webPort}, leased ${d.leased}`);
  }
  check("A keeps its port under the lease", A.leased === A.webPort);
  check("B got another port under the lease", B.leased !== B.webPort);

  begin("sign in through den-edge");
  for (const d of [A, B]) {
    must(d, "stack", "up", d.stack);
    await stackServes(d, A.ports.https);
    before.set(d, await edgeSignIn(d, onPort(d.local, d.leased), d.leased));
  }

  begin("undo step 1: den-edge down, den-edge adopt --undo");
  denEdge("down");
  denEdge("adopt", "--undo");

  begin("undo step 2: edge.server off in each Den");
  if (SKIP_OFF) log("skipped on purpose");
  else
    for (const d of [A, B])
      fs.writeFileSync(path.join(d.root, "config", "local", "user.yml"), "edge:\n  server: off\n");

  begin("undo step 3: den web restart, den edge up");
  for (const d of [A, B]) {
    d.port = webUp(d, "restart");
    must(d, "edge", "up");
    d.shownPort = d.ports.https;
  }

  begin("after the undo: stack up works");
  for (const d of [A, B]) {
    must(d, "stack", "up", d.stack);
    await stackServes(d, d.ports.https);
  }

  begin("after the undo: sign-in");
  for (const d of [A, B]) {
    const url = edgeUrl(d);
    const old = await poll(
      () => session(url, before.get(d)),
      (x) => x.status === 200,
    );
    const kept = old.json?.signedIn === true;
    const same = d.port === d.leased;
    check(
      `${d.name}: the session from before the undo is ${same ? "kept (same port)" : "not kept (port changed)"}`,
      kept === same,
      `port ${d.leased} -> ${d.port}, signedIn ${old.json?.signedIn}`,
    );
    await edgeSignIn(d, onPort(d.local, d.port), d.port);
  }
}

try {
  await main();
  log("\nNOT COVERED: web up --json when the lease moves the port (Monster-Orange/den#3405); skipping the edge.server step; macOS.");
  log("\nRESULT: pass");
} catch (e) {
  log(`\nRESULT: fail at step "${step}": ${e instanceof StepFailed ? e.message : e.stack || e.message}`);
  process.exitCode = 1;
} finally {
  for (const d of [A, B]) {
    run(d, "web", "down");
    run(d, "stack", "down", d.stack);
    run(d, "edge", "down");
  }
  sh(process.execPath, [path.join(EDGE_REPO, "dist", "cli.js"), "status"]);
  sh(process.execPath, [path.join(EDGE_REPO, "dist", "cli.js"), "down"]);
  sh("journalctl", ["--user", "-n", "80", "--no-pager"]);
  sh("docker", ["ps", "-a"]);
}
process.exit(process.exitCode ?? 0);
