import { afterEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { adopt, AdoptError, importEdge, undoAdopt } from "../../src/adopt/adopt.js";
import { openRegistry } from "../../src/registry/registry.js";
import { baseStateDir, defaultStateDir } from "../../src/api/state.js";
import { readSettings } from "../../src/server/settings.js";
import { machine, mutating, snapshot, stackFile, type Machine } from "./helpers/adopt-fixture.js";

const made: Machine[] = [];
const fresh = (over: { marker?: boolean; accessLog?: boolean } = {}): Machine => {
  const m = machine(over);
  made.push(m);
  return m;
};
afterEach(() => {
  for (const m of made.splice(0)) fs.rmSync(m.root, { recursive: true, force: true });
});

const input = (m: Machine) => ({ folder: m.folder, stateDir: m.stateDir, settingsFile: m.settingsFile, exec: m.exec });
const codeOf = async (run: () => unknown): Promise<string | undefined> => {
  try {
    await run();
  } catch (e) {
    return e instanceof AdoptError ? e.code : `other: ${String(e)}`;
  }
  return undefined;
};
const claims = (m: Machine) => openRegistry({ stateDir: m.folder, inUse: async () => false }).claims();

describe("adopt", () => {
  it("keeps the running container: same id, and no docker call that changes anything", async () => {
    const m = fresh();
    const result = await adopt(input(m));
    expect(result.container).toBe("acme-edge");
    expect(mutating(m.calls)).toEqual([]);
    const inspected = m.calls.filter(([, sub]) => sub === "inspect");
    expect(inspected.length).toBeGreaterThan(0);
    expect(m.containerId).toBe("c0ffee0000000000000000000000000000000000000000000000000000000001");
  });

  it("writes settings the server can read, from the running container", async () => {
    const m = fresh();
    await adopt(input(m));
    const settings = readSettings(m.settingsFile);
    expect(settings.publish).toBe(true);
    expect(settings.ports).toEqual({ http: 80, https: 443 });
    expect(settings.image).toBe("traefik:v3.7.17");
    expect(settings.networks).not.toContain("acme-edge");
  });

  it("leaves a marker in the folder and imports each stack route file as a claim of its Den", async () => {
    const m = fresh();
    const result = await adopt(input(m));
    const marker = JSON.parse(fs.readFileSync(path.join(m.folder, "den-edge-adopted.json"), "utf-8")) as { api: number };
    expect(marker.api).toBe(1);
    expect(result.claims).toBe(1);
    expect(claims(m)).toEqual([{ host: "web.shop.acme.localhost", owner: "den1" }]);
  });

  it("points the server at the adopted folder", async () => {
    const m = fresh();
    await adopt(input(m));
    const pointer = JSON.parse(fs.readFileSync(path.join(m.stateDir, "adopted.json"), "utf-8")) as { root: string };
    expect(pointer.root).toBe(m.folder);
  });

  it("refuses a Den too old to know the marker, and changes nothing", async () => {
    const m = fresh({ marker: false });
    const before = snapshot(m.root);
    let detail: string[] = [];
    try {
      await adopt(input(m));
    } catch (e) {
      detail = (e as AdoptError).detail;
      expect((e as AdoptError).code).toBe("den_too_old");
    }
    expect(detail).toEqual(["den1"]);
    expect(snapshot(m.root)).toEqual(before);
  });

  it("refuses a file it cannot read, and changes nothing", async () => {
    const m = fresh();
    fs.writeFileSync(path.join(m.folder, "dynamic", "stack-bad.yml"), "http: [unclosed\n");
    fs.writeFileSync(path.join(m.folder, "claims", "bad.json"), JSON.stringify({ id: "den1", name: "acme", root: "/srv/acme", edgeMarker: 1 }));
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
    expect(snapshot(m.root)).toEqual(before);
  });

  it("stops on a setting the server cannot read (access_log), names it, and changes nothing", async () => {
    const m = fresh({ accessLog: true });
    const before = snapshot(m.root);
    let error: AdoptError | undefined;
    try {
      await adopt(input(m));
    } catch (e) {
      error = e as AdoptError;
    }
    expect(error?.code).toBe("unsupported_setting");
    expect(error?.detail).toEqual(["access_log"]);
    expect(snapshot(m.root)).toEqual(before);
    expect(mutating(m.calls)).toEqual([]);
  });

  it("refuses a folder that is not an edge folder, and a container that is not running", async () => {
    const m = fresh();
    expect(await codeOf(() => adopt({ ...input(m), folder: path.join(m.root, "nothing") }))).toBe("not_an_edge_folder");
    m.running = false;
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("not_running");
    expect(snapshot(m.root)).toEqual(before);
  });

  it("adopting twice changes nothing the second time", async () => {
    const m = fresh();
    await adopt(input(m));
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("already_adopted");
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("the server's folder", () => {
  it("follows the pointer after adopt and goes back after undo", async () => {
    const m = fresh();
    const home = process.env.HOME;
    process.env.HOME = m.root;
    try {
      const where = { stateDir: baseStateDir(), settingsFile: m.settingsFile };
      expect(defaultStateDir()).toBe(baseStateDir());
      await adopt({ ...input(m), stateDir: where.stateDir });
      expect(defaultStateDir()).toBe(m.folder);
      await undoAdopt(where);
      expect(defaultStateDir()).toBe(baseStateDir());
    } finally {
      process.env.HOME = home;
    }
  });
});

describe("adopt --undo", () => {
  it("brings the old files back and removes the marker and the pointer", async () => {
    const m = fresh();
    fs.mkdirSync(path.dirname(m.settingsFile), { recursive: true });
    fs.writeFileSync(m.settingsFile, "publish: false\n");
    const before = snapshot(m.root);
    await adopt(input(m));
    expect(fs.readFileSync(m.settingsFile, "utf-8")).not.toBe("publish: false\n");
    await undoAdopt({ stateDir: m.stateDir, settingsFile: m.settingsFile });
    expect(snapshot(m.root)).toEqual(before);
    expect(fs.readFileSync(m.settingsFile, "utf-8")).toBe("publish: false\n");
  });

  it("removes a settings file adopt created", async () => {
    const m = fresh();
    await adopt(input(m));
    await undoAdopt({ stateDir: m.stateDir, settingsFile: m.settingsFile });
    expect(fs.existsSync(m.settingsFile)).toBe(false);
  });

  it("answers not_adopted when there is nothing to undo, and changes nothing", async () => {
    const m = fresh();
    const before = snapshot(m.root);
    expect(await codeOf(() => undoAdopt({ stateDir: m.stateDir, settingsFile: m.settingsFile }))).toBe("not_adopted");
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("import", () => {
  it("adds another edge's stack claims to the registry of the adopted edge", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = fresh();
    fs.writeFileSync(path.join(other.folder, "dynamic", "stack-shop.yml"), stackFile("blog", "blog-web-1"));
    fs.renameSync(path.join(other.folder, "claims", "shop.json"), path.join(other.folder, "claims", "blog.json"));
    fs.renameSync(path.join(other.folder, "dynamic", "stack-shop.yml"), path.join(other.folder, "dynamic", "stack-blog.yml"));
    const registry = openRegistry({ stateDir: a.folder, inUse: async () => false });
    const result = await importEdge({ ...input(a), folder: other.folder });
    expect(result.claims).toBe(1);
    expect(registry.claims().length).toBe(1);
    const reopened = openRegistry({ stateDir: a.folder, inUse: async () => false });
    expect(reopened.claims().map((c) => c.host).sort()).toEqual(["web.blog.acme.localhost", "web.shop.acme.localhost"]);
  });

  it("answers name_taken when the same host is already claimed, and changes nothing", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = fresh();
    fs.writeFileSync(path.join(other.folder, "claims", "shop.json"), JSON.stringify({ id: "den2", name: "zeta", root: "/srv/zeta", edgeMarker: 1 }));
    const before = snapshot(a.folder);
    expect(await codeOf(() => importEdge({ ...input(a), folder: other.folder }))).toBe("name_taken");
    expect(snapshot(a.folder)).toEqual(before);
  });
});
