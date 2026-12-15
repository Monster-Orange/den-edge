import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { openRegistry, type RegistryOptions } from "../../src/registry/registry.js";

let stateDir: string;
const busy = new Set<number>();

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-reg-"));
  busy.clear();
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const open = (over: Partial<RegistryOptions> = {}) =>
  openRegistry({ stateDir, inUse: async (p) => busy.has(p), ...over });
const den = (name: string, over: Record<string, unknown> = {}) => ({
  label: name,
  root: `/srv/${name}`,
  names: [name],
  domains: [{ name: "acme.localhost" }],
  ...over,
});

describe("port leases", () => {
  it("gives the same id the same port, also after a restart", async () => {
    const first = await open().registerDen("d1", den("one"), {});
    busy.add(first.port);
    const again = await open().registerDen("d1", den("one"), { token: first.token });
    expect(again.port).toBe(first.port);
    expect(again.token).toBeUndefined();
    expect(again.proof).toBe(first.proof);
  });

  it("grants a preferred free port, and not a leased or busy one", async () => {
    const reg = open();
    expect((await reg.registerDen("d1", den("one", { preferredPort: 7780 }), {})).port).toBe(7780);
    expect((await reg.registerDen("d2", den("two", { preferredPort: 7780 }), {})).port).toBe(7800);
    busy.add(7790);
    expect((await reg.registerDen("d3", den("three", { preferredPort: 7790 }), {})).port).toBe(7801);
  });

  it("grants a busy port to the Den that says it is the one listening there", async () => {
    busy.add(7778);
    const r = await open().registerDen("d1", den("one", { preferredPort: 7778, listening: true }), {});
    expect(r.port).toBe(7778);
  });

  it("never gives two Dens one port when they register at once", async () => {
    const reg = open();
    const out = await Promise.all(
      ["a", "b", "c"].map((n) => reg.registerDen(n, den(n), {})),
    );
    expect(new Set(out.map((r) => r.port)).size).toBe(3);
  });

  it("moves a lease when asked, and the route follows", async () => {
    const reg = open();
    const { port, token } = await reg.registerDen("d1", den("one"), {});
    busy.add(port);
    const moved = await reg.newPort("d1", { token });
    expect(moved.port).not.toBe(port);
    expect(reg.routes()).toEqual([
      { host: "one.acme.localhost", owner: "d1", set: null, to: { port: moved.port } },
    ]);
  });

  it("answers port_pool_full when the pool has nothing left", async () => {
    const reg = open({ pool: [7800, 7800] });
    await reg.registerDen("d1", den("one"), {});
    await expect(reg.registerDen("d2", den("two"), {})).rejects.toMatchObject({
      code: "port_pool_full",
    });
    expect(reg.claims().map((c) => c.owner)).toEqual(["d1"]);
  });

  it("lets a released id register again without its old token", async () => {
    const reg = open();
    const first = await reg.registerDen("d1", den("one"), {});
    await reg.releaseDen("d1", { token: first.token });
    const again = await reg.registerDen("d1", den("one"), {});
    expect(again.token).toMatch(/^[0-9a-f]{64}$/);
    expect(again.token).not.toBe(first.token);
  });

  it.each([80, 8443])("never leases the server's own port %i, even to one that says it listens", async (port) => {
    const reg = open({ ports: { http: 80, https: 8443 } });
    const r = await reg.registerDen("d1", den("one", { preferredPort: port, listening: true }), {});
    expect(r.port).toBe(7800);
  });

  it("skips the server's own ports when it picks one from the pool", async () => {
    const reg = open({ pool: [7800, 7803], ports: { http: 7801, https: 7800 } });
    expect((await reg.registerDen("d1", den("one"), {})).port).toBe(7802);
  });

  it("frees the port and names of a released Den", async () => {
    const reg = open();
    const { token } = await reg.registerDen("d1", den("one"), {});
    await reg.releaseDen("d1", { token });
    expect(reg.claims()).toEqual([]);
    expect((await reg.registerDen("d2", den("one"), {})).port).toBe(7800);
  });
});

describe("names have owners", () => {
  it("answers name_taken to a second owner, and keeps nothing of the refused call", async () => {
    const reg = open();
    await reg.registerDen("d1", den("one"), {});
    await expect(reg.registerDen("d2", den("two", { names: ["two", "one"] }), {})).rejects.toMatchObject({
      code: "name_taken",
      host: "one.acme.localhost",
      owner: "d1",
    });
    await expect(
      reg.putRoutes("app", "web", [{ host: "one.acme.localhost", to: { port: 3000 } }], {}),
    ).rejects.toMatchObject({ code: "name_taken", owner: "d1" });
    expect(reg.claims()).toEqual([{ host: "one.acme.localhost", owner: "d1" }]);
  });

  it("answers token_mismatch without the owner's token; the admin needs none", async () => {
    const reg = open();
    await reg.registerDen("d1", den("one"), {});
    for (const call of [
      () => reg.registerDen("d1", den("one"), {}),
      () => reg.newPort("d1", { token: "nope" }),
      () => reg.releaseDen("d1", {}),
      () => reg.putRoutes("d1", "web", [{ host: "x.acme.localhost", to: { port: 1 } }], {}),
      () => reg.releaseClaim("one.acme.localhost", { token: "nope" }),
    ])
      await expect(call()).rejects.toMatchObject({ code: "token_mismatch" });
    await reg.releaseClaim("one.acme.localhost", { admin: true });
    expect(reg.claims()).toEqual([]);
  });

  it("keeps only a hash of the token, in a file only its user reads", async () => {
    const { token } = await open().registerDen("d1", den("one"), {});
    const file = path.join(stateDir, "registry.json");
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(file, "utf-8")).not.toContain(token);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses to start over a registry it cannot read", () => {
    fs.writeFileSync(path.join(stateDir, "registry.json"), "{ nope");
    expect(() => open()).toThrow("registry.json");
  });
});

describe("route sets", () => {
  const web = { host: "shop.acme.localhost", to: { port: 3000 } };
  const api = {
    host: "api.acme.localhost",
    to: { container: "shop-api-1", port: 8080, network: "shop_default" },
  };

  it("gives a new owner a token once, replaces a set, and deletes it", async () => {
    const reg = open();
    const first = await reg.putRoutes("app", "web", [web, api], {});
    expect(first.urls).toEqual(["https://shop.acme.localhost", "https://api.acme.localhost"]);
    const next = await reg.putRoutes("app", "web", [api], { token: first.token });
    expect(next.token).toBeUndefined();
    expect(reg.routes()).toEqual([{ ...api, owner: "app", set: "web" }]);
    await reg.deleteRoutes("app", "web", { token: first.token });
    expect(reg.claims()).toEqual([]);
  });

  it.each([
    ["unparsable", "shop"],
    ["unparsable", [{ host: "not a host", to: { port: 1 } }]],
    ["unparsable", [{ host: "a.acme.localhost", to: { port: 70000 } }]],
    ["no_routers", []],
    ["no_services", [{ host: "a.acme.localhost" }]],
    ["unknown_service", [{ host: "a.acme.localhost", to: { container: "c", port: 1 } }]],
  ])("answers route_invalid %s", async (reason, routes) => {
    await expect(open().putRoutes("app", "web", routes, {})).rejects.toMatchObject({
      code: "route_invalid",
      reason,
    });
  });

  it("refuses an owner id that is not a plain name", async () => {
    await expect(open().putRoutes("__proto__", "web", [web], {})).rejects.toMatchObject({
      code: "bad_request",
    });
  });
});

describe("domains", () => {
  const files = { strategy: "files", cert: "/c/full.pem", key: "/c/key.pem" };

  it("answers domain_conflict to a second certificate source, and takes none as 'use what is there'", async () => {
    const reg = open();
    await reg.registerDen("d1", den("one", { domains: [{ name: "x.example.com", tls: files }] }), {});
    await expect(
      reg.registerDen("d2", den("two", { domains: [{ name: "x.example.com", tls: { strategy: "mkcert" } }] }), {}),
    ).rejects.toMatchObject({ code: "domain_conflict", host: "x.example.com", owner: "d1" });
    await reg.registerDen("d2", den("two", { domains: [{ name: "x.example.com" }] }), {});
    expect(reg.domains()).toEqual([{ name: "x.example.com", aliases: [], tls: files }]);
  });

  it("answers domain_conflict to a source that differs from the configured one, in any key order", async () => {
    const reg = open({
      domains: [{ name: "x.example.com", aliases: [], tls: { key: files.key, cert: files.cert, strategy: "files" } }],
    });
    await reg.registerDen("d1", den("one", { domains: [{ name: "x.example.com", tls: files }] }), {});
    await expect(
      reg.registerDen("d2", den("two", { domains: [{ name: "x.example.com", tls: { strategy: "none" } }] }), {}),
    ).rejects.toMatchObject({ code: "domain_conflict", host: "x.example.com" });
  });

  it("adds a domain it does not know with mkcert, and claims a name under each alias", async () => {
    const reg = open();
    const r = await reg.registerDen("d1", den("one", { domains: [{ name: "a.localhost", aliases: ["b.localhost"] }] }), {});
    expect(r.urls).toEqual(["https://one.a.localhost", "https://one.b.localhost"]);
    expect(reg.domains()[0]!.tls).toEqual({ strategy: "mkcert" });
  });

  it("keeps a configured domain over what a Den says, and names a port that is not the usual one", async () => {
    const reg = open({
      ports: { http: 8080, https: 8443 },
      domains: [{ name: "plain.localhost", aliases: [], tls: { strategy: "none" } }],
    });
    const r = await reg.registerDen("d1", den("one", { domains: [{ name: "plain.localhost" }, { name: "s.localhost" }] }), {});
    expect(r.urls).toEqual(["http://one.plain.localhost:8080", "https://one.s.localhost:8443"]);
  });
});
