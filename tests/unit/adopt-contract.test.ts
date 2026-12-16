import { afterEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { adopt, AdoptError, importEdge, undoAdopt } from "../../src/adopt/adopt.js";
import { openRegistry } from "../../src/registry/registry.js";
import { startServer } from "../../src/server/serve.js";
import { machine, stackFile, type FixtureOptions, type Machine } from "./helpers/adopt-fixture.js";
import { fakeDocker } from "./helpers/docker.js";

const made: Machine[] = [];
const fresh = (over: FixtureOptions = {}): Machine => {
  const m = machine(over);
  made.push(m);
  return m;
};
afterEach(() => {
  for (const m of made.splice(0)) fs.rmSync(m.root, { recursive: true, force: true });
});

const input = (m: Machine) => ({ folder: m.folder, stateDir: m.stateDir, settingsFile: m.settingsFile, exec: m.exec });
const lockOf = (folder: string) => path.join(folder, "live-sync.lock");
const markerOf = (folder: string) => path.join(folder, "den-edge-adopted.json");
const holdAsDen = (folder: string) => fs.writeFileSync(lockOf(folder), JSON.stringify({ pid: process.pid, token: "den" }), { flag: "wx" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const codeOf = async (run: () => unknown): Promise<string | undefined> => {
  try {
    await run();
  } catch (e) {
    return e instanceof AdoptError ? e.code : `other: ${String(e)}`;
  }
  return undefined;
};
const held = (folder: string): { pid?: number; token?: string } =>
  fs.existsSync(lockOf(folder)) ? (JSON.parse(fs.readFileSync(lockOf(folder), "utf-8")) as { pid: number; token: string }) : {};
const hosts = (folder: string) =>
  openRegistry({ stateDir: folder, inUse: async () => false }).claims().map((c) => c.host).sort();

const second = (): Machine => {
  const other = fresh();
  fs.writeFileSync(path.join(other.folder, "claims", "shop.json"), JSON.stringify({ id: "den2", name: "zeta", root: other.denRoot, edgeMarker: 1 }));
  fs.writeFileSync(path.join(other.folder, "dynamic", "stack-shop.yml"), stackFile("blog", "blog-web-1"));
  fs.renameSync(path.join(other.folder, "claims", "shop.json"), path.join(other.folder, "claims", "blog.json"));
  fs.renameSync(path.join(other.folder, "dynamic", "stack-shop.yml"), path.join(other.folder, "dynamic", "stack-blog.yml"));
  return other;
};

describe("the folder's lock, the one Den takes", () => {
  it("is held in Den's shape while adopt reads and writes, and is gone after", async () => {
    const m = fresh();
    const seen: number[] = [];
    m.onCall = () => {
      const lock = held(m.folder);
      if (typeof lock.token === "string") seen.push(lock.pid!);
    };
    await adopt(input(m));
    expect(seen.length).toBeGreaterThan(0);
    expect(fs.existsSync(lockOf(m.folder))).toBe(false);
  });

  it("makes adopt wait for a Den that is copying", async () => {
    const m = fresh();
    holdAsDen(m.folder);
    const run = adopt(input(m));
    await sleep(200);
    expect(fs.existsSync(markerOf(m.folder))).toBe(false);
    fs.rmSync(lockOf(m.folder));
    await run;
    expect(fs.existsSync(markerOf(m.folder))).toBe(true);
  });

  it("gives up with edge_busy and changes nothing when the lock stays held", async () => {
    const m = fresh();
    holdAsDen(m.folder);
    expect(await codeOf(() => adopt({ ...input(m), lockWaitMs: 100 }))).toBe("edge_busy");
    expect(fs.existsSync(markerOf(m.folder))).toBe(false);
    expect(held(m.folder).token).toBe("den");
  });

  it("is taken over from a process that is gone", async () => {
    const m = fresh();
    fs.writeFileSync(lockOf(m.folder), JSON.stringify({ pid: 2 ** 22 + 7, token: "dead" }));
    await adopt({ ...input(m), lockWaitMs: 500 });
    expect(fs.existsSync(markerOf(m.folder))).toBe(true);
  });

  it("is waited for by undo", async () => {
    const m = fresh();
    await adopt(input(m));
    holdAsDen(m.folder);
    expect(await codeOf(() => undoAdopt({ ...input(m), lockWaitMs: 100 }))).toBe("edge_busy");
    expect(fs.existsSync(markerOf(m.folder))).toBe(true);
  });

  it("is held by the server of an adopted folder while it copies", async () => {
    const m = fresh();
    await adopt(input(m));
    const docker = fakeDocker(() => m.folder);
    let copies = 0;
    let unlocked = 0;
    const exec: typeof docker.exec = (cmd, args, opts) => {
      if (args.includes("compose") || args[0] === "exec") {
        copies++;
        if (typeof held(m.folder).token !== "string") unlocked++;
      }
      return docker.exec(cmd, args, opts);
    };
    const server = await startServer({ stateDir: m.folder, settingsFile: m.settingsFile, version: "1.0.0", name: "acme", exec, inUse: async () => false });
    await server.close();
    expect(copies).toBeGreaterThan(0);
    expect(unlocked).toBe(0);
    expect(fs.existsSync(lockOf(m.folder))).toBe(false);
  });
});

describe("an imported folder", () => {
  it("is marked, so its Den stops writing there, and undo removes the mark", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = second();
    await importEdge({ ...input(a), folder: other.folder, exec: other.exec });
    const mark = JSON.parse(fs.readFileSync(markerOf(other.folder), "utf-8")) as { api: number; importedInto: string };
    expect(mark).toEqual({ api: 1, importedInto: a.folder });
    await undoAdopt(input(a));
    expect(fs.existsSync(markerOf(other.folder))).toBe(false);
    expect(fs.existsSync(markerOf(a.folder))).toBe(false);
  });

  it("keeps a mark that names another edge when this edge is undone", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = second();
    await importEdge({ ...input(a), folder: other.folder, exec: other.exec });
    const theirs = JSON.stringify({ api: 1, importedInto: path.join(a.root, "another-edge") });
    fs.writeFileSync(markerOf(other.folder), theirs);
    await undoAdopt(input(a));
    expect(fs.readFileSync(markerOf(other.folder), "utf-8")).toBe(theirs);
    expect(fs.existsSync(markerOf(a.folder))).toBe(false);
  });

  it("holds its own lock while it is imported", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = second();
    holdAsDen(other.folder);
    expect(await codeOf(() => importEdge({ ...input(a), folder: other.folder, lockWaitMs: 100 }))).toBe("edge_busy");
    expect(fs.existsSync(markerOf(other.folder))).toBe(false);
    expect(hosts(a.folder)).toEqual(["web.shop.acme.localhost"]);
  });

  it("is refused a second time", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = second();
    await importEdge({ ...input(a), folder: other.folder, exec: other.exec });
    expect(await codeOf(() => importEdge({ ...input(a), folder: other.folder }))).toBe("already_adopted");
  });

  it("is not marked when the import is refused", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = fresh();
    fs.writeFileSync(path.join(other.folder, "claims", "shop.json"), JSON.stringify({ id: "den2", name: "zeta", root: other.denRoot, edgeMarker: 1 }));
    expect(await codeOf(() => importEdge({ ...input(a), folder: other.folder }))).toBe("name_taken");
    expect(fs.existsSync(markerOf(other.folder))).toBe(false);
    await undoAdopt(input(a));
  });
});

describe("an undo that stops half-way", () => {
  const imported = async () => {
    const a = fresh();
    fs.mkdirSync(path.dirname(a.settingsFile), { recursive: true });
    fs.writeFileSync(a.settingsFile, "publish: true\n");
    await adopt(input(a));
    const other = second();
    await importEdge({ ...input(a), folder: other.folder, exec: other.exec });
    return { a, other };
  };
  const undone = (a: Machine, other: Machine) => {
    expect(fs.existsSync(markerOf(a.folder))).toBe(false);
    expect(fs.existsSync(markerOf(other.folder))).toBe(false);
    expect(fs.readFileSync(a.settingsFile, "utf-8")).toBe("publish: true\n");
    expect(fs.existsSync(path.join(a.folder, "adopt-backup"))).toBe(false);
  };

  it("changes nothing when an imported folder is busy, and works the next time", async () => {
    const { a, other } = await imported();
    const settings = fs.readFileSync(a.settingsFile, "utf-8");
    holdAsDen(other.folder);
    expect(await codeOf(() => undoAdopt({ ...input(a), lockWaitMs: 100 }))).toBe("edge_busy");
    expect(fs.readFileSync(a.settingsFile, "utf-8")).toBe(settings);
    fs.rmSync(lockOf(other.folder));
    await undoAdopt(input(a));
    undone(a, other);
  });

  it("can be run again after it failed with the old files already back", async () => {
    const { a, other } = await imported();
    const mark = fs.readFileSync(markerOf(other.folder), "utf-8");
    fs.rmSync(markerOf(other.folder));
    fs.mkdirSync(markerOf(other.folder));
    expect(await codeOf(() => undoAdopt(input(a)))).toBeDefined();
    fs.rmdirSync(markerOf(other.folder));
    fs.writeFileSync(markerOf(other.folder), mark);
    await undoAdopt(input(a));
    undone(a, other);
  });

  it("still finishes when an imported folder has been deleted", async () => {
    const { a, other } = await imported();
    fs.rmSync(other.folder, { recursive: true });
    await undoAdopt(input(a));
    expect(fs.existsSync(markerOf(a.folder))).toBe(false);
  });
});

describe("claims left by a Den that no longer exists", () => {
  const dead = (over: FixtureOptions = {}) => fresh({ denGone: true, marker: false, ...over });

  it("are dropped and named when nothing of theirs runs", async () => {
    const m = dead();
    const result = await adopt(input(m));
    expect(result.dropped).toEqual([{ stack: "shop", owner: "den1", root: m.denRoot }]);
    expect(result.claims).toBe(0);
    expect(hosts(m.folder)).toEqual([]);
  });

  it("are dropped even when their containers are gone and the route file cannot be resolved", async () => {
    const m = dead();
    delete m.networks["shop-web-1"];
    expect((await adopt(input(m))).dropped.map((d) => d.stack)).toEqual(["shop"]);
  });

  it("leave their files alone, so undo brings the old edge back as it was", async () => {
    const m = dead();
    const claim = path.join(m.folder, "claims", "shop.json");
    const route = path.join(m.folder, "dynamic", "stack-shop.yml");
    const before = [fs.readFileSync(claim, "utf-8"), fs.readFileSync(route, "utf-8")];
    await adopt(input(m));
    await undoAdopt(input(m));
    expect([fs.readFileSync(claim, "utf-8"), fs.readFileSync(route, "utf-8")]).toEqual(before);
  });

  it("do not leave their stack's network as a setting of the edge", async () => {
    const m = dead({ headerNetworks: ["shop-acme_default"], edgeExtraNetworks: ["shop-acme_default"] });
    await adopt(input(m));
    expect(fs.readFileSync(m.settingsFile, "utf-8")).not.toContain("shop-acme_default");
  });

  it("do not take a network of the person's own that only starts with the stack's name", async () => {
    const m = dead({ edgeExtraNetworks: ["shop-proxy", "shop-acme_default", "shop-acme--db"] });
    await adopt(input(m));
    const settings = fs.readFileSync(m.settingsFile, "utf-8");
    expect(settings).toContain("shop-proxy");
    expect(settings).not.toContain("shop-acme_default");
    expect(settings).not.toContain("shop-acme--db");
  });

  const claim = (m: Machine, stack: string, root?: string) =>
    fs.writeFileSync(path.join(m.folder, "claims", `${stack}.json`), JSON.stringify({ id: "den1", name: "acme", ...(root ? { root } : {}) }));

  it("stay while one of that owner's folders is still there", async () => {
    const m = dead();
    const live = path.join(m.root, "live");
    fs.mkdirSync(live);
    claim(m, "two", live);
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });

  it("stay when the owner's folder cannot be read", async () => {
    const m = dead();
    fs.symlinkSync(m.denRoot, m.denRoot);
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });

  it("stay when one of that owner's claims names no folder", async () => {
    const m = dead();
    claim(m, "two");
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });

  it("stay, and stop adopt, while a container they route to runs", async () => {
    const m = dead();
    m.up.add("shop-web-1");
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });

  it("stay while a compose project of their stack runs", async () => {
    const m = dead();
    m.projects = ["shop-acme"];
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });

  it("stay when docker cannot say what runs", async () => {
    const m = dead();
    m.projects = null;
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });

  it("stay while a process listens on a port they route to", async () => {
    const listener = net.createServer();
    await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
    try {
      const m = dead();
      const port = (listener.address() as net.AddressInfo).port;
      fs.writeFileSync(path.join(m.folder, "dynamic", "stack-shop.yml"), stackFile("shop", "x").replace("http://x:8080", `http://127.0.0.1:${port}`));
      expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
    } finally {
      listener.close();
    }
  });

  it("are not those of a Den whose folder is still there", async () => {
    const m = fresh({ marker: false });
    expect(await codeOf(() => adopt(input(m)))).toBe("den_too_old");
  });
});
