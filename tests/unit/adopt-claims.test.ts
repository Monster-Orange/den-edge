import { afterEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { adopt, AdoptError, undoAdopt } from "../../src/adopt/adopt.js";
import { openRegistry } from "../../src/registry/registry.js";
import { machine, snapshot, stackFile, type FixtureOptions, type Machine } from "./helpers/adopt-fixture.js";

const made: Machine[] = [];
afterEach(() => {
  for (const m of made.splice(0)) fs.rmSync(m.root, { recursive: true, force: true });
});

const claimFile = (m: Machine, stack: string) => path.join(m.folder, "claims", `${stack}.json`);
const routeFile = (m: Machine, project: string) => path.join(m.folder, "dynamic", `stack-${project}.yml`);

const claim = (m: Machine, stack: string, id: string, root = m.denRoot) =>
  fs.writeFileSync(claimFile(m, stack), JSON.stringify({ id, name: id, root, edgeMarker: 1 }));
const route = (m: Machine, project: string, stack: string) => {
  fs.writeFileSync(routeFile(m, project), stackFile(stack, `${project}-web-1`));
  m.networks[`${project}-web-1`] = ["acme-edge"];
};

const den = (projects: Record<string, string>, claims: Record<string, string>, over: FixtureOptions = {}): Machine => {
  const m = machine(over);
  made.push(m);
  fs.rmSync(claimFile(m, "shop"));
  fs.rmSync(routeFile(m, "shop"));
  for (const [stack, id] of Object.entries(claims)) claim(m, stack, id);
  for (const [project, stack] of Object.entries(projects)) route(m, project, stack);
  return m;
};

const input = (m: Machine) => ({ folder: m.folder, stateDir: m.stateDir, settingsFile: m.settingsFile, exec: m.exec });
const owners = (m: Machine) =>
  openRegistry({ stateDir: m.folder, inUse: async () => false })
    .claims()
    .map((c) => `${c.host} ${c.owner}`)
    .sort();
const codeOf = async (run: () => unknown): Promise<string | undefined> => {
  try {
    await run();
  } catch (e) {
    return e instanceof AdoptError ? e.code : `other: ${String(e)}`;
  }
  return undefined;
};

describe("a claim named for the stack, and a route file named for the stack and its workspace", () => {
  it("is the file's owner", async () => {
    const m = den({ "shop-main": "shop" }, { shop: "den1" });
    await adopt(input(m));
    expect(owners(m)).toEqual(["web.shop.acme.localhost den1"]);
  });

  it("is found when the stack and the workspace have hyphens", async () => {
    const m = den({ "a-b-c-d": "a-b" }, { "a-b": "den1" });
    await adopt(input(m));
    expect(owners(m)).toEqual(["web.a-b.acme.localhost den1"]);
  });

  it("goes to the stack its routes name when two claims begin the file's name", async () => {
    const m = den({ "a-b-c": "a" }, { a: "den1", "a-b": "den2" });
    await adopt(input(m));
    expect(owners(m)).toEqual(["web.a.acme.localhost den1"]);
  });

  it("does not go to a claim of a shorter stack name", async () => {
    const m = den({ "shop-front-main": "shop-front" }, { shop: "den2" });
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
  });

  it("is not dropped with a gone Den's claim of a shorter stack name", async () => {
    const m = den({ "shop-front-main": "shop-front" }, { shop: "den2" }, { denGone: true });
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
  });

  it("goes to its own claim beside a claim of a shorter stack name", async () => {
    const m = den({ "shop-main": "shop", "shop-front-main": "shop-front" }, { shop: "den2", "shop-front": "den1" });
    await adopt(input(m));
    expect(owners(m)).toEqual(["web.shop-front.acme.localhost den1", "web.shop.acme.localhost den2"]);
  });

  it("is refused when no claim holds the file", async () => {
    const m = den({ "shopfront-main": "shopfront" }, { shop: "den1" });
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
  });

  it("leaves the same files after undo", async () => {
    const m = den({ "shop-main": "shop", "a-b-c": "a-b" }, { shop: "den1", "a-b": "den2" });
    const before = snapshot(m.folder);
    await adopt(input(m));
    await undoAdopt(input(m));
    expect(snapshot(m.folder)).toEqual(before);
  });

  it("is dropped with its file when its Den is gone", async () => {
    const m = den({ "shop-main": "shop" }, { shop: "den1" }, { denGone: true });
    expect((await adopt(input(m))).dropped).toEqual([{ stack: "shop", owner: "den1", root: m.denRoot }]);
    expect(owners(m)).toEqual([]);
  });

  it("is one stack with the file whose header names it", async () => {
    const m = den({ "shop-main": "shop" }, { shop: "den1" }, { denGone: true });
    const header = { id: "den1", name: "den1", root: m.denRoot, stack: "shop", edgeMarker: 1 };
    const file = routeFile(m, "shop-main");
    fs.writeFileSync(file, `# den-claim: ${JSON.stringify(header)}\n${fs.readFileSync(file, "utf-8")}`);
    expect((await adopt(input(m))).dropped).toEqual([{ stack: "shop", owner: "den1", root: m.denRoot }]);
    expect(owners(m)).toEqual([]);
  });

  it("is not dropped while a container of its file runs", async () => {
    const m = den({ "shop-main": "shop" }, { shop: "den1" }, { denGone: true });
    m.up.add("shop-main-web-1");
    expect((await adopt(input(m))).dropped).toEqual([]);
    expect(owners(m)).toEqual(["web.shop.acme.localhost den1"]);
  });
});
