import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { connectEdge } from "../dist/client/client.js";
import { sh } from "../dist/edge/exec.js";
import { proxyDown } from "../dist/server/proxy.js";
import { startServer } from "../dist/server/serve.js";

const HTTP = 18080;
const HTTPS = 18443;
const NAME = "edgecheck";
const run = promisify(execFile);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-edge-check-"));
const stateDir = path.join(dir, "state");
const settingsFile = path.join(dir, "config.yml");
const logFile = process.env.CHECK_OUT || path.join(dir, "check.log");
const rawDir = path.join(dir, "raw");
const RAW_PORT = 19001;
fs.mkdirSync(rawDir);
fs.writeFileSync(settingsFile, `ports: { http: ${HTTP}, https: ${HTTPS} }\ninclude: [${rawDir}]\n`);
const rawFile = path.join(rawDir, "extra.yml");
fs.writeFileSync(
  rawFile,
  [
    "http:",
    "  routers:",
    "    rawcheck:",
    "      entryPoints: [websecure]",
    "      rule: Host(`raw.acme.localhost`)",
    "      service: rawcheck",
    "      tls: {}",
    "  services:",
    "    rawcheck:",
    "      loadBalancer:",
    `        servers: [{ url: "http://host.docker.internal:${RAW_PORT}" }]`,
    "",
  ].join("\n"),
);

const log = (line) => {
  console.log(line);
  fs.appendFileSync(logFile, `${line}\n`);
};
const docker = (...args) => {
  const r = sh("docker", args);
  log(`$ docker ${args.join(" ")}\n${r.out}${r.err}`);
  return r;
};
const start = () => startServer({ stateDir, settingsFile, version: "check", name: NAME });
const denOf = (name) => ({ label: name, root: dir, names: [name], domains: [{ name: "acme.localhost" }] });
const den = denOf("check");
const fail = (message) => {
  throw new Error(message);
};

const get = async (host, expected) => {
  const ca = path.join(stateDir, "ca", "rootCA.pem");
  let last = "";
  for (let i = 0; i < 30; i++) {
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
      if (stdout === expected) return stdout;
      last = `answered ${JSON.stringify(stdout.slice(0, 80))}`;
      await sleep(1000);
    } catch (e) {
      last = String(e.stderr || e.message);
      await sleep(1000);
    }
  }
  return fail(`no expected answer over https from ${host} after 30 tries: ${last}`);
};

const serve = async (port, text) => {
  const s = http.createServer((_, res) => res.end(text));
  await new Promise((resolve) => s.listen(port, "0.0.0.0", resolve));
  return s;
};

let server;
let stackCreated = false;
const services = [];
try {
  log(`state folder ${stateDir}`);
  server = await start();
  const edge = connectEdge({ socket: path.join(stateDir, "api.sock") });
  log(`step: up -> ${JSON.stringify(await edge.status())}`);

  const first = await edge.register("check", den);
  log(`step: register -> port ${first.port}, applied ${first.applied}`);
  if (!first.applied) fail(`register was not applied: ${first.problem}`);

  services.push(await serve(first.port, "hello from the test service"));

  const body = await get("check.acme.localhost", "hello from the test service");
  log(`step: https request -> ${body}`);

  services.push(await serve(RAW_PORT, "hello from the raw file"));
  await get("raw.acme.localhost", "hello from the raw file");
  log("step: a raw proxy file from an include folder is served");

  const stackNet = `${NAME}-stack`;
  docker("network", "create", stackNet);
  stackCreated = true;
  const started = docker("run", "-d", "--name", `${NAME}-app`, "--network", stackNet, "hashicorp/http-echo:1.0", "-text=hello from a container");
  if (started.code !== 0) fail(`the test container did not start: ${started.err}`);
  const routed = await edge.putRoutes("check", "stack", [{ host: "stack.acme.localhost", to: { container: `${NAME}-app`, port: 5678, network: stackNet } }], first.token);
  if (!routed.applied) fail(`the container route was not applied: ${routed.problem}`);
  await get("stack.acme.localhost", "hello from a container\n");
  log("step: a route to a container on another network is served");

  const ports = docker("port", `${NAME}-edge`).out;
  if (!ports.includes(String(HTTP)) || !ports.includes(String(HTTPS))) fail("the proxy does not publish the check ports");
  if (/:(80|443)\b/.test(ports)) fail("the proxy publishes port 80 or 443");
  log("step: only the check ports are published");

  await server.close();
  server = await start();
  const second = await edge.register("check", den, first.token);
  log(`step: restart -> port ${second.port}, applied ${second.applied}`);
  if (!second.applied) fail(`the restarted server did not apply: ${second.problem}`);
  if (second.port !== first.port) fail(`the port changed after a restart: ${first.port} -> ${second.port}`);
  await get("check.acme.localhost", "hello from the test service");
  log("step: same port and still served after a restart");

  const other = await edge.register("check2", denOf("check2"));
  log(`step: a second name after the restart -> port ${other.port}, applied ${other.applied}`);
  if (!other.applied) fail(`the second name was not applied: ${other.problem}`);
  services.push(await serve(other.port, "hello from the second service"));
  await get("check2.acme.localhost", "hello from the second service");
  log("step: a name added by the restarted server is served");

  fs.rmSync(rawFile);
  await server.refresh();
  await get("raw.acme.localhost", "404 page not found\n");
  log("step: a raw file that is removed is no longer served");

  docker("logs", "--tail", "50", `${NAME}-edge`);
  await server.close();
  server = undefined;
  proxyDown(stateDir, sh);
  const listed = docker("ps", "-a", "--filter", `name=^${NAME}-edge$`, "-q");
  if (listed.code !== 0) fail("docker ps failed after down");
  if (listed.out.trim()) fail("the proxy container is still there after down");
  log("step: down removed the proxy");
  log("RESULT: pass");
} catch (e) {
  log(`RESULT: fail: ${e.message}`);
  process.exitCode = 1;
} finally {
  for (const s of services) s.close();
  if (server) await server.close().catch(() => undefined);
  if (process.exitCode) {
    docker("logs", "--tail", "100", `${NAME}-edge`);
    proxyDown(stateDir, sh);
  }
  if (stackCreated) {
    sh("docker", ["rm", "-f", `${NAME}-app`]);
    sh("docker", ["network", "disconnect", `${NAME}-stack`, `${NAME}-edge`]);
    sh("docker", ["network", "rm", `${NAME}-stack`]);
  }
  sh("docker", ["network", "rm", `${NAME}-edge`]);
  if (!logFile.startsWith(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
