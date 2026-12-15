import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as yaml from "yaml";
import { connectEdge } from "../../src/client/client.js";
import { startServer, type ServerOptions } from "../../src/server/serve.js";
import { fakeDocker, type FakeDocker } from "./helpers/docker.js";

let dir: string;
let docker: FakeDocker;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-src-"));
  docker = fakeDocker(() => path.join(dir, "state"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const routesD = () => path.join(dir, "routes.d");
const raw = () => path.join(dir, "raw");
const write = (folder: string, name: string, text: string) => {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, name), text);
};
const start = async (over: Partial<ServerOptions> = {}) => {
  const server = await startServer({
    stateDir: path.join(dir, "state"),
    settingsFile: path.join(dir, "config.yml"),
    version: "1.0.0",
    exec: docker.exec,
    inUse: async () => false,
    ...over,
  });
  closers.push(server.close);
  return { server, edge: connectEdge({ socket: path.join(dir, "state", "api.sock") }) };
};
const den = (name: string) => ({ label: name, root: `/srv/${name}`, names: [name], domains: [{ name: "acme.localhost" }] });
const routeFile = (owner: string, hosts: string[]) =>
  `version: 1\nowner: ${owner}\nroutes:\n${hosts.map((h) => `  - host: ${h}\n    to: { port: 3000 }`).join("\n")}\n`;
const hostsServed = (): string[] =>
  Object.values((yaml.parse(docker.synced).http?.routers ?? {}) as Record<string, { rule: string }>).map((r) => r.rule);
const served = (host: string) => hostsServed().includes(`Host(\`${host}\`)`);
const rejected = async (edge: ReturnType<typeof connectEdge>) => (await edge.status()).rejected ?? [];

describe("routes.d", () => {
  it("serves the routes of a file dropped in, and removes them when the file goes", async () => {
    write(routesD(), "shop.yml", routeFile("shop-app", ["shop.acme.localhost"]));
    const { server, edge } = await start();
    await edge.register("d1", den("one"));
    expect(served("shop.acme.localhost")).toBe(true);
    expect((await edge.claims()).map((c) => c.host)).toContain("shop.acme.localhost");
    fs.rmSync(path.join(routesD(), "shop.yml"));
    await server.refresh();
    expect(served("shop.acme.localhost")).toBe(false);
    expect((await edge.claims()).map((c) => c.host)).not.toContain("shop.acme.localhost");
  });

  it("rejects a file that asks for a host another owns, whole, and serves the others", async () => {
    const { server, edge } = await start();
    await edge.register("d1", den("one"));
    write(routesD(), "a-good.yml", routeFile("good", ["good.acme.localhost"]));
    write(routesD(), "b-bad.yml", routeFile("bad", ["fine.acme.localhost", "one.acme.localhost"]));
    await server.refresh();
    expect(served("good.acme.localhost")).toBe(true);
    expect(served("fine.acme.localhost")).toBe(false);
    expect(await rejected(edge)).toEqual([
      expect.objectContaining({ source: "b-bad.yml", code: "name_taken", host: "one.acme.localhost", owner: "d1" }),
    ]);
  });

  it.each([
    ["not: [valid", "unparsable"],
    ["version: 2\nowner: x\nroutes: []\n", "bad_file"],
    ["version: 1\nowner: x\nroutes: [{ host: 'not a host', to: { port: 1 } }]\n", "bad_file"],
  ])("rejects a bad file (%#) by code", async (text, code) => {
    write(routesD(), "bad.yml", text);
    const { edge } = await start();
    expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "bad.yml", code })]);
  });

  it("keeps a file's routes when another file drops out, and picks a changed file up on refresh", async () => {
    write(routesD(), "a.yml", routeFile("a", ["a.acme.localhost"]));
    write(routesD(), "b.yml", routeFile("b", ["b.acme.localhost"]));
    const { server } = await start();
    fs.rmSync(path.join(routesD(), "a.yml"));
    write(routesD(), "b.yml", routeFile("b", ["b2.acme.localhost"]));
    await server.refresh();
    expect(served("a.acme.localhost")).toBe(false);
    expect(served("b.acme.localhost")).toBe(false);
    expect(served("b2.acme.localhost")).toBe(true);
  });
});

describe("routes.d, changes while the server runs", () => {
  it("serves a file again after its owner changes, with no rejection", async () => {
    write(routesD(), "shop.yml", routeFile("first", ["shop.acme.localhost"]));
    const { server, edge } = await start();
    write(routesD(), "shop.yml", routeFile("second", ["shop.acme.localhost"]));
    await server.refresh();
    expect(served("shop.acme.localhost")).toBe(true);
    expect(await rejected(edge)).toEqual([]);
    expect((await edge.claims()).find((c) => c.host === "shop.acme.localhost")?.owner).toBe("file-second");
  });

  it("serves a renamed file's hosts at once, with no gap", async () => {
    write(routesD(), "old.yml", routeFile("shop", ["shop.acme.localhost"]));
    const { server } = await start();
    fs.renameSync(path.join(routesD(), "old.yml"), path.join(routesD(), "new.yml"));
    await server.refresh();
    expect(served("shop.acme.localhost")).toBe(true);
  });

  it("keeps what is served when the folder cannot be read, and says so", async () => {
    write(routesD(), "shop.yml", routeFile("shop", ["shop.acme.localhost"]));
    const { server, edge } = await start();
    fs.chmodSync(routesD(), 0o000);
    try {
      await server.refresh();
      expect(served("shop.acme.localhost")).toBe(true);
      expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "routes.d", code: "unreadable" })]);
    } finally {
      fs.chmodSync(routesD(), 0o755);
    }
  });

  it("removes the routes of a file edited into something invalid", async () => {
    write(routesD(), "shop.yml", routeFile("shop", ["shop.acme.localhost"]));
    const { server, edge } = await start();
    write(routesD(), "shop.yml", "not: [valid");
    await server.refresh();
    expect(served("shop.acme.localhost")).toBe(false);
    expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "shop.yml", code: "unparsable" })]);
  });
});

describe("include folders", () => {
  const settings = () => fs.writeFileSync(path.join(dir, "config.yml"), `include: [${raw()}]\n`);
  const good = `http:\n  routers:\n    tools:\n      rule: Host(\`tools.acme.localhost\`)\n      service: tools\n  services:\n    tools:\n      loadBalancer:\n        servers: [{ url: "http://127.0.0.1:9000" }]\n`;

  it("copies a valid raw file in beside the generated routes, and drops it when it goes", async () => {
    settings();
    write(raw(), "tools.yml", good);
    const { server, edge } = await start();
    await edge.register("d1", den("one"));
    const names = () => Object.keys(docker.files).filter((f) => f.startsWith("inc-"));
    expect(names()).toHaveLength(1);
    expect(docker.files[names()[0]!]).toBe(good);
    fs.rmSync(path.join(raw(), "tools.yml"));
    await server.refresh();
    expect(names()).toEqual([]);
  });

  it("serves a .yaml file, under a name the proxy's copy picks up, beside a .yml of the same name", async () => {
    settings();
    write(raw(), "tools.yml", good);
    write(raw(), "tools.yaml", good.replaceAll("tools", "more").replace("Host(`more.", "Host(`more2."));
    await start();
    const copied = Object.keys(docker.files).filter((f) => f.startsWith("inc-"));
    expect(copied).toHaveLength(2);
    expect(new Set(copied).size).toBe(2);
  });

  it("keeps the files it served when an include folder cannot be read, and says so", async () => {
    settings();
    write(raw(), "tools.yml", good);
    const { server, edge } = await start();
    fs.chmodSync(raw(), 0o000);
    try {
      await server.refresh();
      expect(Object.keys(docker.files).filter((f) => f.startsWith("inc-"))).toHaveLength(1);
      expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "raw", code: "unreadable" })]);
    } finally {
      fs.chmodSync(raw(), 0o755);
    }
  });

  it("keeps the copy of a file that cannot be read for a moment, and says so", async () => {
    settings();
    write(raw(), "tools.yml", good);
    const { server, edge } = await start();
    fs.chmodSync(path.join(raw(), "tools.yml"), 0o000);
    try {
      await server.refresh();
      expect(Object.keys(docker.files).filter((f) => f.startsWith("inc-"))).toHaveLength(1);
      expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "raw/tools.yml", code: "unreadable" })]);
    } finally {
      fs.chmodSync(path.join(raw(), "tools.yml"), 0o644);
    }
  });

  it("keeps the files it served before a restart when the folder cannot be read at start", async () => {
    settings();
    write(raw(), "tools.yml", good);
    const first = await start();
    await first.server.close();
    closers.pop();
    fs.chmodSync(raw(), 0o000);
    try {
      await start();
      expect(Object.keys(docker.files).filter((f) => f.startsWith("inc-"))).toHaveLength(1);
    } finally {
      fs.chmodSync(raw(), 0o755);
    }
  });

  it("refuses a host another owns whatever its letter case", async () => {
    settings();
    const { server, edge } = await start();
    await edge.register("d1", den("one"));
    write(raw(), "x.yml", good.replace("tools.acme.localhost", "ONE.Acme.localhost"));
    await server.refresh();
    expect(await rejected(edge)).toEqual([expect.objectContaining({ code: "name_taken", host: "one.acme.localhost" })]);
  });

  it.each(["to-https", "route-0123456789abcdef", "proof-0123456789abcdef"])("refuses a raw file that defines the server's own name %s", async (name) => {
    settings();
    write(raw(), "x.yml", good.replaceAll("tools", name));
    const { edge } = await start();
    expect(Object.keys(docker.files).filter((f) => f.startsWith("inc-"))).toEqual([]);
    expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "raw/x.yml", code: "reserved_name" })]);
  });

  it.each([
    ["a name that starts den-", good.replaceAll("tools", "den-tools"), "reserved_name"],
    ["the edge proof header", `${good}  middlewares:\n    m:\n      headers: { customRequestHeaders: { X-Den-Edge-Proof: x } }\n`, "edge_proof"],
    ["a host another owns", good.replace("tools.acme.localhost", "one.acme.localhost"), "name_taken"],
    ["a router with no service", "http:\n  routers:\n    a:\n      rule: Host(`a.acme.localhost`)\n      service: nope\n", "unknown_service"],
    ["text that is not YAML", "not: [valid", "unparsable"],
  ])("refuses a raw file with %s", async (_what, text, code) => {
    settings();
    write(raw(), "x.yml", text);
    const { server, edge } = await start();
    await edge.register("d1", den("one"));
    await server.refresh();
    expect(Object.keys(docker.files).filter((f) => f.startsWith("inc-"))).toEqual([]);
    expect(await rejected(edge)).toEqual([expect.objectContaining({ code })]);
  });

  it("refuses a second raw file that defines a name the first one defines", async () => {
    settings();
    write(raw(), "a.yml", good);
    write(raw(), "b.yml", good);
    const { edge } = await start();
    expect(await rejected(edge)).toEqual([expect.objectContaining({ source: "raw/b.yml", code: "duplicate_name" })]);
  });
});
