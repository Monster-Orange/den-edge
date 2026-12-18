import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as yaml from "yaml";
import { adminToken } from "../../src/api/state.js";
import { connectEdge } from "../../src/client/client.js";
import { startServer, type ServerOptions } from "../../src/server/serve.js";
import { readSettings } from "../../src/server/settings.js";
import { fakeDocker, type FakeDocker } from "./helpers/docker.js";

let dir: string;
let docker: FakeDocker;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-srv-"));
  docker = fakeDocker(() => dir);
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const start = async (over: Partial<ServerOptions> = {}) => {
  const server = await startServer({
    stateDir: dir,
    settingsFile: path.join(dir, "config.yml"),
    version: "1.0.0",
    exec: docker.exec,
    inUse: async () => false,
    ...over,
  });
  closers.push(server.close);
  return { server, edge: connectEdge({ socket: path.join(dir, "api.sock") }) };
};
const den = (name: string, domain = "acme.localhost") => ({
  label: name,
  root: `/srv/${name}`,
  names: [name],
  domains: [{ name: domain }],
});
const routes = () => yaml.parse(docker.synced);
const routerFor = (host: string) =>
  Object.values(routes().http.routers as Record<string, Record<string, unknown>>).find(
    (r) => r.rule === `Host(\`${host}\`)`,
  )!;

describe("settings", () => {
  const write = (text: string) => fs.writeFileSync(path.join(dir, "config.yml"), text);

  it("takes a name for its proxy container, with no default set in the settings", () => {
    expect(readSettings(path.join(dir, "config.yml")).container).toBeUndefined();
    write("container: second-edge\n");
    expect(readSettings(path.join(dir, "config.yml")).container).toBe("second-edge");
  });

  it("needs no file", () => {
    expect(readSettings(path.join(dir, "config.yml"))).toMatchObject({
      publish: true,
      ports: { http: 80, https: 443 },
      portPool: [7800, 7999],
      domains: [],
      image: "traefik:v3.7.17",
    });
  });

  it("reads domains, ports and the pool, with ~ as the home folder", () => {
    write(
      "publish: false\nport_pool: [7900, 7901]\ndomains:\n  - name: x.example.com\n    tls: { strategy: files, cert: ~/c.pem, key: /k.pem }\n",
    );
    const s = readSettings(path.join(dir, "config.yml"));
    expect(s.publish).toBe(false);
    expect(s.portPool).toEqual([7900, 7901]);
    expect(s.domains).toEqual([
      { name: "x.example.com", aliases: [], tls: { strategy: "files", cert: path.join(os.homedir(), "c.pem"), key: "/k.pem" } },
    ]);
  });

  it("reads the include folders and the Docker label network, with ~ as the home folder", () => {
    write("include: [~/traefik, /srv/raw]\ndocker_labels: { network: apps-network }\n");
    const s = readSettings(path.join(dir, "config.yml"));
    expect(s.include).toEqual([path.join(os.homedir(), "traefik"), "/srv/raw"]);
    expect(s.dockerLabels).toEqual({ network: "apps-network" });
    expect(readSettings(path.join(dir, "none.yml"))).toMatchObject({ include: [], dockerLabels: null });
  });

  it.each([
    ["colour: blue", "colour"],
    ["ports: { http: 0, https: 443 }", "ports"],
    ["port_pool: [9, 1]", "port_pool"],
    ["domains: [{ name: 'not a name' }]", "domains"],
    ["include: /x", "include"],
    ["include: [1]", "include"],
    ["docker_labels: {}", "docker_labels"],
    ["docker_labels: { network: '' }", "docker_labels"],
    ["container: ''", "container"],
    ["container: 7", "container"],
    ["container: Second-edge", "container"],
    ["container: second", "container"],
    ["container: 'a b-edge'", "container"],
    ["container: -edge", "container"],
    ["access_log: true", "access_log"],
  ])("refuses %s, naming the key", (text, key) => {
    write(text);
    expect(() => readSettings(path.join(dir, "config.yml"))).toThrow(expect.objectContaining({ key }));
  });
});

describe("the server", () => {
  it("creates the proxy and gives a registered Den a route with its own proof", async () => {
    const { edge } = await start();
    const one = await edge.register("d1", den("one"));
    const two = await edge.register("d2", den("two"));
    await edge.putRoutes("app", "web", [{ host: "shop.acme.localhost", to: { port: 3000 } }]);
    expect(one.applied).toBe(true);
    expect(docker.calls).toContainEqual(expect.arrayContaining(["compose", "up", "-d"]));
    const compose = yaml.parse(fs.readFileSync(path.join(dir, "compose.yml"), "utf-8"));
    expect(compose.services.edge.container_name).toBe("den-edge");
    expect(compose.services.edge.ports).toEqual(["80:80", "443:443"]);
    const { http } = routes();
    const proofOf = (host: string) => {
      const [mw] = (routerFor(host).middlewares as string[] | undefined) ?? [];
      return mw ? http.middlewares[mw].headers.customRequestHeaders["X-Den-Edge-Proof"] : null;
    };
    expect(proofOf("one.acme.localhost")).toBe(one.proof);
    expect(proofOf("two.acme.localhost")).toBe(two.proof);
    expect(proofOf("shop.acme.localhost")).toBeNull();
    const service = http.services[routerFor("one.acme.localhost").service as string];
    expect(service.loadBalancer.servers).toEqual([{ url: `http://host.docker.internal:${one.port}` }]);
    expect((await edge.routes()).map((r) => r.state)).toEqual(["applied", "applied", "applied"]);
  });

  it("reads Docker labels on the configured network, through the socket proxy", async () => {
    fs.writeFileSync(path.join(dir, "config.yml"), "docker_labels: { network: apps-network }\n");
    const { edge } = await start();
    await edge.register("d1", den("one"));
    const compose = yaml.parse(fs.readFileSync(path.join(dir, "compose.yml"), "utf-8"));
    expect(Object.keys(compose.services)).toEqual(["edge", "docker-proxy"]);
    expect(compose.services.edge.command).toContain("--providers.docker.network=apps-network");
    expect(Object.keys(compose.networks)).toContain("apps-network");
  });

  it.each([
    ["docker_labels: { network: apps-network }\n", "apps-network"],
    ["networks: [shared-net]\n", "shared-net"],
  ])("says which network is missing when the proxy cannot join it (%#)", async (config, network) => {
    const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
    fs.writeFileSync(path.join(dir, "config.yml"), config);
    docker.missingNetworks = [network];
    const { edge } = await start();
    const r = await edge.register("d1", den("one"));
    expect(r).toMatchObject({ applied: false, problem: "network_missing" });
    expect(docker.calls.some((c) => c.includes("up"))).toBe(false);
    expect((await edge.status()).problem).toEqual({ code: "network_missing", network });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(network));
    docker.missingNetworks = [];
    await edge.register("d2", den("two"));
    expect((await edge.status()).problem).toBeUndefined();
    logged.mockRestore();
  });

  it("publishes no port behind a front proxy", async () => {
    fs.writeFileSync(path.join(dir, "config.yml"), "publish: false\n");
    const { edge } = await start();
    await edge.register("d1", den("one"));
    const compose = yaml.parse(fs.readFileSync(path.join(dir, "compose.yml"), "utf-8"));
    expect(compose.services.edge.ports).toBeUndefined();
    expect(await edge.status()).toMatchObject({ publish: false, https: true });
  });

  it("serves plain http for a domain with no certificate", async () => {
    const { edge } = await start();
    await edge.register("d1", { ...den("one"), domains: [{ name: "plain.localhost", tls: { strategy: "none" } }] });
    const router = routerFor("one.plain.localhost");
    expect(router.entryPoints).toEqual(["web"]);
    expect(router.tls).toBeUndefined();
    expect(routes().tls).toBeUndefined();
  });

  it("signs with the CA folder it is sent, and refuses a folder with no CA, running no mkcert", async () => {
    const { edge } = await start();
    const ca = path.join(dir, "shared", "mkcert");
    fs.mkdirSync(ca, { recursive: true });
    const domains = [{ name: "acme.localhost", tls: { strategy: "mkcert" as const, ca } }];
    const refused = await edge.register("d1", { ...den("one"), domains });
    expect(refused).toMatchObject({ applied: false, problem: "cert_failed" });
    expect(docker.caRoots).toEqual([]);
    const shown = (await edge.status()).problem;
    expect(shown).toMatchObject({ code: "cert_failed", host: "acme.localhost" });
    expect(shown).not.toHaveProperty("network");
    fs.writeFileSync(path.join(ca, "rootCA.pem"), "ca");
    fs.writeFileSync(path.join(ca, "rootCA-key.pem"), "key");
    const again = await edge.register("d1", { ...den("one"), domains }, refused.token);
    expect(again.applied).toBe(true);
    expect(docker.caRoots).toEqual([ca]);
  });

  it("starts the proxy again when the first https domain arrives after a plain start", async () => {
    const { edge } = await start();
    const ups = () => docker.calls.filter((c) => c.includes("compose") && c.includes("up")).length;
    await edge.register("d1", { ...den("one"), domains: [{ name: "plain.localhost", tls: { strategy: "none" } }] });
    const plain = ups();
    await edge.register("d2", den("two"));
    expect(ups()).toBe(plain + 1);
    const compose = yaml.parse(fs.readFileSync(path.join(dir, "compose.yml"), "utf-8"));
    expect(compose.services.edge.ports).toEqual(["80:80", "443:443"]);
    await edge.register("d3", den("three"));
    expect(ups()).toBe(plain + 1);
  });

  it("runs compose up again after one failed, even though the file did not change", async () => {
    const { edge, server } = await start();
    const ups = () => docker.calls.filter((c) => c.includes("compose") && c.includes("up")).length;
    await edge.register("d1", { ...den("one"), domains: [{ name: "plain.localhost", tls: { strategy: "none" } }] });
    const before = ups();
    docker.failUps = 1;
    const failed = await edge.register("d2", den("two"));
    expect(failed).toMatchObject({ applied: false, problem: "docker_down" });
    expect(ups()).toBe(before + 1);
    expect((await server.refresh()).applied).toBe(true);
    expect(ups()).toBe(before + 2);
  });

  it("gives a Den's own extra routes no proof", async () => {
    const { edge } = await start();
    const one = await edge.register("d1", den("one"));
    await edge.putRoutes("d1", "web", [{ host: "shop.acme.localhost", to: { port: 3000 } }], one.token);
    expect(routerFor("one.acme.localhost").middlewares).toHaveLength(1);
    expect(routerFor("shop.acme.localhost").middlewares).toBeUndefined();
  });

  it("makes one certificate per domain, with deeper names spelled out, and makes it once", async () => {
    const { edge } = await start();
    await edge.register("d1", den("one"));
    await edge.register("d2", den("two", "zeta.localhost"));
    await edge.putRoutes("app", "web", [{ host: "a.b.acme.localhost", to: { port: 1 } }]);
    const made = () => docker.calls.filter((c) => c[0] === "mkcert").map((c) => c.slice(5));
    expect(made()).toEqual([
      ["acme.localhost", "*.acme.localhost"],
      ["zeta.localhost", "*.zeta.localhost"],
      ["acme.localhost", "*.acme.localhost", "a.b.acme.localhost"],
    ]);
    expect(routes().tls.certificates).toEqual([
      { certFile: "/etc/edge/certs/acme.localhost.pem", keyFile: "/etc/edge/certs/acme.localhost-key.pem" },
      { certFile: "/etc/edge/certs/zeta.localhost.pem", keyFile: "/etc/edge/certs/zeta.localhost-key.pem" },
    ]);
  });

  it("copies your own certificate, and loads it again when the file changes", async () => {
    const cert = path.join(dir, "full.pem");
    const key = path.join(dir, "key.pem");
    fs.writeFileSync(cert, "one");
    fs.writeFileSync(key, "k");
    fs.writeFileSync(
      path.join(dir, "config.yml"),
      `domains:\n  - name: x.example.com\n    tls: { strategy: files, cert: ${cert}, key: ${key} }\n`,
    );
    const { server, edge } = await start();
    await edge.register("d1", den("one", "x.example.com"));
    const before = docker.synced;
    fs.writeFileSync(cert, "two");
    await server.refresh();
    expect(fs.readFileSync(path.join(dir, "certs", "x.example.com.pem"), "utf-8")).toBe("two");
    expect(docker.synced).not.toBe(before);
    expect(fs.statSync(path.join(dir, "certs", "x.example.com-key.pem")).mode & 0o777).toBe(0o600);
  });

  it("answers cert_failed for one domain and keeps routing the others", async () => {
    docker.mkcertFails = ["bad.localhost"];
    const { edge } = await start();
    await edge.register("d1", den("one"));
    const two = await edge.register("d2", den("two", "bad.localhost"));
    expect(two).toMatchObject({ applied: false, problem: "cert_failed" });
    expect(routerFor("one.acme.localhost")).toBeDefined();
    expect(routerFor("two.bad.localhost")).toBeUndefined();
  });

  it("leases while Docker is down and applies when it is back", async () => {
    docker.up = false;
    const { server, edge } = await start();
    const r = await edge.register("d1", den("one"));
    expect(r).toMatchObject({ port: 7800, applied: false, problem: "docker_down" });
    expect(await edge.status()).toMatchObject({ docker: false });
    docker.up = true;
    await server.refresh();
    expect(routerFor("one.acme.localhost")).toBeDefined();
    expect(await edge.status()).toMatchObject({ docker: true });
  });

  it("starts the proxy again only when it is not running", async () => {
    const { server } = await start();
    const ups = () => docker.calls.filter((c) => c.includes("up")).length;
    expect(ups()).toBe(1);
    await server.refresh();
    expect(ups()).toBe(1);
    docker.running = false;
    await server.refresh();
    expect(ups()).toBe(2);
  });

  it("a second edge with its own container name never touches the first one's container", async () => {
    fs.writeFileSync(path.join(dir, "config.yml"), "container: second-edge\n");
    docker.running = true;
    docker.label = dir;
    const { edge } = await start();
    const r = await edge.register("d1", den("one"));
    expect(r.applied).toBe(true);
    const compose = yaml.parse(fs.readFileSync(path.join(dir, "compose.yml"), "utf-8"));
    expect(compose.services.edge.container_name).toBe("second-edge");
    const named = docker.calls.flat().filter((a) => /(^|-)edge(-|$)/.test(a) && !a.includes("/"));
    expect(named).toContain("second-edge");
    expect(named).not.toContain("den-edge");
    expect((await edge.status()).container).toBe("second-edge");
  });

  it("refuses to start when the setting and the adopted name disagree", async () => {
    fs.writeFileSync(path.join(dir, "config.yml"), "container: second-edge\n");
    await expect(start({ name: "acme" })).rejects.toMatchObject({ key: "container" });
  });

  it("an adopted name and the same setting agree", async () => {
    fs.writeFileSync(path.join(dir, "config.yml"), "container: acme-edge\n");
    const { edge } = await start({ name: "acme" });
    expect((await edge.status()).container).toBe("acme-edge");
  });

  it("leaves a proxy that another folder owns alone", async () => {
    docker.running = true;
    docker.label = "/somewhere/else";
    const { edge } = await start();
    const r = await edge.register("d1", den("one"));
    expect(r).toMatchObject({ applied: false, problem: "name_taken" });
    expect(docker.calls.some((c) => c.includes("compose") || c.includes("exec"))).toBe(false);
  });

  it("joins the network of a container route", async () => {
    const { edge } = await start();
    await edge.putRoutes("app", "web", [
      { host: "api.acme.localhost", to: { container: "shop-api-1", port: 8080, network: "shop_default" } },
    ]);
    expect(docker.calls).toContainEqual(["docker", "network", "connect", "shop_default", "den-edge"]);
    expect(docker.calls).toContainEqual(expect.arrayContaining(["api.acme.localhost", "*.api.acme.localhost"]));
    const router = routerFor("api.acme.localhost");
    expect(routes().http.services[router.service as string].loadBalancer.servers).toEqual([
      { url: "http://shop-api-1:8080" },
    ]);
  });

  it("answers already_running to a second start, naming the first, and touches nothing", async () => {
    await start();
    const before = docker.calls.length;
    await expect(start({ version: "2.0.0" })).rejects.toMatchObject({
      code: "already_running",
      owner: `pid ${process.pid} version 1.0.0`,
    });
    expect(docker.calls.length).toBe(before);
  });

  it("has every Den's route after many register at once", async () => {
    const { edge } = await start();
    const names = ["a", "b", "c", "d", "e"];
    await Promise.all(names.map((n) => edge.register(n, den(n))));
    for (const n of names) expect(routerFor(`${n}.acme.localhost`)).toBeDefined();
  });

  it("takes over a lock written before the machine last started, whoever has that process id now", async () => {
    const lock = path.join(dir, "server.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, version: "0.9.0" }));
    fs.utimesSync(lock, new Date(0), new Date(0));
    const { edge } = await start();
    expect(await edge.available()).toBe(true);
  });

  it("stops only for the admin token", async () => {
    let stopped = 0;
    const { edge } = await start({ onShutdown: () => void stopped++ });
    await expect(edge.request("POST", "/v1/shutdown", {}, "nope")).rejects.toMatchObject({ code: "token_mismatch" });
    await edge.request("POST", "/v1/shutdown", {}, adminToken(dir));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(1);
  });
});
