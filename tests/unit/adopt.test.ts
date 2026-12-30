import { afterEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { adopt, adoptedOrg, AdoptError, importEdge, undoAdopt } from "../../src/adopt/adopt.js";
import { openRegistry } from "../../src/registry/registry.js";
import { baseStateDir, defaultStateDir } from "../../src/api/state.js";
import { acquireLock } from "../../src/server/lock.js";
import { startServer } from "../../src/server/serve.js";
import { readSettings } from "../../src/server/settings.js";
import { down, type ServiceDeps } from "../../src/service/manage.js";
import { machine, mutating, snapshot, stackFile, type FixtureOptions, type Machine } from "./helpers/adopt-fixture.js";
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

  it("adopts an edge made before the read limit flag, changing nothing (issue 3459)", async () => {
    const m = fresh({ noReadLimit: true });
    expect(await codeOf(() => adopt(input(m)))).toBeUndefined();
    expect(mutating(m.calls)).toEqual([]);
    expect(readSettings(m.settingsFile).args).toEqual([]);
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

  it("keeps a service_label someone had set, so up still installs their job", async () => {
    const m = machine();
    fs.mkdirSync(path.dirname(m.settingsFile), { recursive: true });
    fs.writeFileSync(m.settingsFile, "service_label: com.acme.edge-trial\n");
    await adopt(input(m));
    expect(readSettings(m.settingsFile).serviceLabel).toBe("com.acme.edge-trial");
  });

  it.each(["123", "1.0", "true", "null"])("writes the label %j back as a string", async (label) => {
    const m = machine();
    fs.mkdirSync(path.dirname(m.settingsFile), { recursive: true });
    fs.writeFileSync(m.settingsFile, `service_label: "${label}"\n`);
    await adopt(input(m));
    expect(readSettings(m.settingsFile).serviceLabel).toBe(label);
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
    fs.writeFileSync(path.join(other.folder, "claims", "shop.json"), JSON.stringify({ id: "den2", name: "zeta", root: other.denRoot, edgeMarker: 1 }));
    const before = snapshot(a.folder);
    expect(await codeOf(() => importEdge({ ...input(a), folder: other.folder }))).toBe("name_taken");
    expect(snapshot(a.folder)).toEqual(before);
  });
});

const detailOf = async (run: () => unknown): Promise<string[]> => {
  try {
    await run();
  } catch (e) {
    return e instanceof AdoptError ? e.detail : [`other: ${String(e)}`];
  }
  return [];
};

describe("the adopted container", () => {
  it("is the one the server starts and the one down stops", async () => {
    const m = fresh();
    await adopt(input(m));
    expect(adoptedOrg(m.stateDir)).toBe("acme");
    const docker = fakeDocker(() => m.folder);
    const server = await startServer({
      stateDir: m.folder,
      settingsFile: m.settingsFile,
      version: "1.0.0",
      name: adoptedOrg(m.stateDir),
      exec: docker.exec,
      inUse: async () => false,
    });
    await server.close();
    expect(fs.readFileSync(path.join(m.folder, "compose.yml"), "utf-8")).toContain("container_name: acme-edge");
    expect(docker.calls.flat()).not.toContain("den-edge");
  });

  it("is brought down through the adopted folder's compose file", async () => {
    const m = fresh();
    const base = path.join(m.root, ".local", "share", "den-edge");
    await adopt({ ...input(m), stateDir: base });
    const calls: string[][] = [];
    const deps: ServiceDeps = {
      platform: "linux",
      home: m.root,
      uid: 1,
      node: "node",
      path: "",
      packageDir: "",
      yamlDir: "",
      version: "1.0.0",
      exec: (cmd, args) => {
        calls.push([cmd, ...args]);
        return { code: 0, out: "", err: "" };
      },
      running: async () => null,
      shutdown: async () => {},
    };
    await down(deps);
    const stopped = calls.find((c) => c.includes("down") && c.includes("compose"));
    expect(stopped).toContain(path.join(m.folder, "compose.yml"));
  });
});

describe("a running server", () => {
  it("makes import refuse, and changes nothing", async () => {
    const a = fresh();
    await adopt(input(a));
    const other = fresh();
    fs.renameSync(path.join(other.folder, "claims", "shop.json"), path.join(other.folder, "claims", "blog.json"));
    fs.writeFileSync(path.join(other.folder, "dynamic", "stack-blog.yml"), stackFile("blog", "blog-web-1"));
    fs.rmSync(path.join(other.folder, "dynamic", "stack-shop.yml"));
    const release = acquireLock(a.folder, "1.0.0");
    try {
      const before = snapshot(a.folder);
      expect(await codeOf(() => importEdge({ ...input(a), folder: other.folder }))).toBe("server_running");
      expect(snapshot(a.folder)).toEqual(before);
    } finally {
      release();
    }
  });

  it("makes adopt refuse, and changes nothing", async () => {
    const m = fresh();
    const release = acquireLock(m.stateDir, "1.0.0");
    try {
      const before = snapshot(m.folder);
      expect(await codeOf(() => adopt(input(m)))).toBe("server_running");
      expect(snapshot(m.folder)).toEqual(before);
    } finally {
      release();
    }
  });

  it("makes undo refuse", async () => {
    const m = fresh();
    await adopt(input(m));
    const release = acquireLock(m.folder, "1.0.0");
    try {
      expect(await codeOf(() => undoAdopt({ stateDir: m.stateDir, settingsFile: m.settingsFile }))).toBe("server_running");
    } finally {
      release();
    }
  });
});

describe("settings the old edge had", () => {
  it("copies mounts, arguments, the PROXY protocol and the idle limit", async () => {
    const m = fresh({ extraMount: true, extraArg: true, proxyIps: ["10.0.0.0/8"], idleSeconds: 5 });
    await adopt(input(m));
    const settings = readSettings(m.settingsFile);
    expect(settings.mounts).toEqual({ "/srv/data": "/data" });
    expect(settings.args).toEqual(["--log.format=json"]);
    expect(settings.proxyProtocolTrustedIps).toEqual(["10.0.0.0/8"]);
    expect(settings.upstreamIdleSeconds).toBe(5);
  });

  it("stops on the Docker provider and names it, changing nothing", async () => {
    const m = fresh({ dockerLabels: true });
    const before = snapshot(m.root);
    expect(await detailOf(() => adopt(input(m)))).toEqual(["docker_labels"]);
    expect(snapshot(m.root)).toEqual(before);
  });

  it("stops on a volume mount it cannot hold", async () => {
    const m = fresh({ volumeMount: true });
    const before = snapshot(m.root);
    expect(await detailOf(() => adopt(input(m)))).toEqual(["mount /vol"]);
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("undo after the server has run", () => {
  it("puts back the compose file, the certificates and the other files the server wrote", async () => {
    const m = fresh();
    const before = snapshot(m.root);
    await adopt(input(m));
    const docker = fakeDocker(() => m.folder);
    const server = await startServer({
      stateDir: m.folder,
      settingsFile: m.settingsFile,
      version: "1.0.0",
      name: adoptedOrg(m.stateDir),
      exec: docker.exec,
      inUse: async () => false,
    });
    await server.close();
    expect(snapshot(m.folder)["compose.yml"]).not.toBe(before[path.relative(m.root, path.join(m.folder, "compose.yml"))]);
    await undoAdopt({ stateDir: m.stateDir, settingsFile: m.settingsFile });
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("a second folder", () => {
  it("is refused while one is adopted, and the first can still be undone", async () => {
    const a = fresh();
    await adopt(input(a));
    const b = fresh();
    const before = snapshot(b.root);
    expect(await codeOf(() => adopt({ ...input(b), stateDir: a.stateDir, settingsFile: a.settingsFile }))).toBe("already_adopted");
    expect(snapshot(b.root)).toEqual(before);
    await undoAdopt({ stateDir: a.stateDir, settingsFile: a.settingsFile });
    expect(fs.existsSync(path.join(a.folder, "den-edge-adopted.json"))).toBe(false);
  });
});

describe("a stack on two networks", () => {
  it("gets the network its container is on", async () => {
    const m = fresh({ headerNetworks: ["shop_a", "shop_b"], containerNetworks: ["shop_b", "acme-edge"] });
    m.networks["shop-web-1"] = ["shop_b"];
    await adopt(input(m));
    const registry = openRegistry({ stateDir: m.folder, inUse: async () => false });
    expect(registry.routes()).toEqual([
      { host: "web.shop.acme.localhost", owner: "den1", set: "shop", to: { container: "shop-web-1", port: 8080, network: "shop_b" } },
    ]);
  });

  it("is refused when the container's network cannot be found", async () => {
    const m = fresh({ headerNetworks: ["shop_a", "shop_b"] });
    m.networks["shop-web-1"] = ["unrelated"];
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("a container of the same name from another folder", () => {
  it("is not read", async () => {
    const m = fresh({ label: "/somewhere/else" });
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("not_an_edge_folder");
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("route files the importer does not understand", () => {
  it.each([
    ["a condition beside Host", "Host(`web.shop.acme.localhost`) && PathPrefix(`/x`)"],
    ["a rule that is not a host", "PathPrefix(`/x`)"],
  ])("refuses %s", async (_name, rule) => {
    const m = fresh();
    fs.writeFileSync(path.join(m.folder, "dynamic", "stack-shop.yml"), stackFile("shop", "shop-web-1", rule));
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
    expect(snapshot(m.root)).toEqual(before);
  });

  it("refuses an https upstream and a second server", async () => {
    const m = fresh();
    const file = path.join(m.folder, "dynamic", "stack-shop.yml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf-8").replace("http://shop-web-1:8080", "https://shop-web-1:8080"));
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
    fs.writeFileSync(file, fs.readFileSync(file, "utf-8").replace("https://shop-web-1:8080", "http://shop-web-1:8080\n          - url: http://shop-web-2:8080"));
    expect(await codeOf(() => adopt(input(m)))).toBe("bad_file");
  });
});

describe("the certificates folder", () => {
  const certs = (m: Machine): string => path.join(m.folder, "certs");

  it("is the same folder after undo, with its old files back", async () => {
    const m = fresh();
    const held = fs.opendirSync(certs(m));
    const inode = fs.statSync(certs(m)).ino;
    await adopt(input(m));
    fs.writeFileSync(path.join(certs(m), "edge.pem"), "changed by the server");
    fs.writeFileSync(path.join(certs(m), "new.pem"), "made by the server");
    await undoAdopt({ stateDir: m.stateDir, settingsFile: m.settingsFile });
    held.closeSync();
    expect(fs.statSync(certs(m)).ino).toBe(inode);
    expect(fs.readFileSync(path.join(certs(m), "edge.pem"), "utf-8")).toBe("cert");
    expect(fs.existsSync(path.join(certs(m), "new.pem"))).toBe(false);
  });

  it("is the same folder after an adopt that fails while writing", async () => {
    const m = fresh();
    const taken = {
      version: 1,
      owners: {},
      dens: {},
      sets: { other: { set: [{ host: "web.shop.acme.localhost", to: { port: 1 } }] } },
      domains: {},
    };
    fs.writeFileSync(path.join(m.folder, "registry.json"), JSON.stringify(taken));
    const held = fs.opendirSync(certs(m));
    const inode = fs.statSync(certs(m)).ino;
    const before = snapshot(m.root);
    expect(await codeOf(() => adopt(input(m)))).toBe("name_taken");
    held.closeSync();
    expect(fs.statSync(certs(m)).ino).toBe(inode);
    expect(snapshot(m.root)).toEqual(before);
  });
});

describe("the networks of the stacks", () => {
  const networksOf = (m: Machine): string[] => readSettings(m.settingsFile).networks;

  it("are not saved as settings of the edge", async () => {
    const m = fresh({ headerNetworks: ["shop_net"], edgeExtraNetworks: ["shop_net"] });
    await adopt(input(m));
    expect(networksOf(m)).toEqual([]);
  });

  it("leave the edge's other networks in place", async () => {
    const m = fresh({ headerNetworks: ["shop_net"], edgeExtraNetworks: ["shop_net", "keep_net"] });
    await adopt(input(m));
    expect(networksOf(m)).toEqual(["keep_net"]);
  });
});

describe("a pointer without a marker", () => {
  it("makes adoptedOrg stop with an error, and answers nothing when there is no pointer", async () => {
    const m = fresh();
    expect(adoptedOrg(m.stateDir)).toBeUndefined();
    await adopt(input(m));
    fs.rmSync(path.join(m.folder, "den-edge-adopted.json"));
    expect(() => adoptedOrg(m.stateDir)).toThrow(AdoptError);
  });
});
