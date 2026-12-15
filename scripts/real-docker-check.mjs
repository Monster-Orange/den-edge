import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connectEdge } from "../dist/client/client.js";
import { sh } from "../dist/edge/exec.js";
import { proxyDown } from "../dist/server/proxy.js";
import { startServer } from "../dist/server/serve.js";

const HTTP = 18080;
const HTTPS = 18443;
const NAME = "edgecheck";
const HOST = "check.acme.localhost";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-edge-check-"));
const stateDir = path.join(dir, "state");
const settingsFile = path.join(dir, "config.yml");
const logFile = process.env.CHECK_OUT || path.join(dir, "check.log");
fs.writeFileSync(settingsFile, `ports: { http: ${HTTP}, https: ${HTTPS} }\n`);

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
const den = { label: "check", root: dir, names: ["check"], domains: [{ name: "acme.localhost" }] };
const fail = (message) => {
  throw new Error(message);
};

const get = async () => {
  const ca = path.join(stateDir, "ca", "rootCA.pem");
  let last = "";
  for (let i = 0; i < 30; i++) {
    try {
      return execFileSync(
        "curl",
        ["-sS", "--max-time", "5", "--cacert", ca, "--resolve", `${HOST}:${HTTPS}:127.0.0.1`, `https://${HOST}:${HTTPS}/`],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      last = String(e.stderr || e.message);
      await sleep(1000);
    }
  }
  return fail(`no answer over https after 30 tries: ${last}`);
};

let server;
let service;
try {
  log(`state folder ${stateDir}`);
  server = await start();
  const edge = connectEdge({ socket: path.join(stateDir, "api.sock") });
  log(`step: up -> ${JSON.stringify(await edge.status())}`);

  const first = await edge.register("check", den);
  log(`step: register -> port ${first.port}, applied ${first.applied}`);
  if (!first.applied) fail(`register was not applied: ${first.problem}`);

  service = http.createServer((_, res) => res.end("hello from the test service"));
  await new Promise((resolve) => service.listen(first.port, "0.0.0.0", resolve));

  const body = await get();
  log(`step: https request -> ${body}`);
  if (body !== "hello from the test service") fail("the request did not reach the test service");

  const ports = docker("port", `${NAME}-edge`).out;
  if (!ports.includes(String(HTTP)) || !ports.includes(String(HTTPS))) fail("the proxy does not publish the check ports");
  if (/:(80|443)\b/.test(ports)) fail("the proxy publishes port 80 or 443");
  log("step: only the check ports are published");

  await server.close();
  server = await start();
  const second = await edge.register("check", den, first.token);
  log(`step: restart -> port ${second.port}, applied ${second.applied}`);
  if (second.port !== first.port) fail(`the port changed after a restart: ${first.port} -> ${second.port}`);
  if ((await get()) !== "hello from the test service") fail("no answer after the restart");
  log("step: same port and still served after a restart");

  docker("logs", "--tail", "50", `${NAME}-edge`);
  await server.close();
  server = undefined;
  proxyDown(stateDir, sh);
  const left = docker("ps", "-a", "--filter", `name=^${NAME}-edge$`, "-q").out.trim();
  if (left) fail("the proxy container is still there after down");
  log("step: down removed the proxy");
  log("RESULT: pass");
} catch (e) {
  log(`RESULT: fail: ${e.message}`);
  process.exitCode = 1;
} finally {
  service?.close();
  if (server) await server.close().catch(() => undefined);
  if (process.exitCode) {
    docker("logs", "--tail", "100", `${NAME}-edge`);
    proxyDown(stateDir, sh);
  }
  sh("docker", ["network", "rm", `${NAME}-edge`]);
}
