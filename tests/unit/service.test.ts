import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { down, up, type ServiceDeps } from "../../src/service/manage.js";
import { compareVersions, launchdPlist, systemdUnit } from "../../src/service/units.js";

let home: string;
let pkg: string;
let calls: string[][];
let running: string | null;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "edge-home-"));
  pkg = path.join(home, "pkg");
  for (const d of ["dist", "node_modules/yaml"]) fs.mkdirSync(path.join(pkg, d), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), '{"version":"1.2.0","type":"module"}');
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
  fs.writeFileSync(path.join(pkg, "node_modules/yaml/package.json"), "{}");
  calls = [];
  running = null;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const deps = (over: Partial<ServiceDeps> = {}): ServiceDeps => ({
  platform: "darwin",
  home,
  uid: 501,
  node: "/usr/bin/node",
  path: "/opt/bin:/usr/bin",
  packageDir: pkg,
  yamlDir: path.join(pkg, "node_modules/yaml"),
  version: "1.2.0",
  exec: (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "bootstrap" || args[1] === "restart") running = "1.2.0";
    return { code: 0, out: "", err: "" };
  },
  running: async () => running,
  shutdown: async () => {
    calls.push(["shutdown"]);
    running = null;
  },
  waitMs: 200,
  ...over,
});
const plist = () => path.join(home, "Library/LaunchAgents/com.den-edge.server.plist");

describe("the service files", () => {
  const o = { node: "/usr/bin/node", cli: "/s/dist/cli.js", path: "/a:/b", log: "/s/server.log" };

  it("keeps the server running under launchd", () => {
    const text = launchdPlist({ ...o, path: "/a&b" });
    expect(text).toContain("<string>com.den-edge.server</string>");
    expect(text).toMatch(/<string>\/usr\/bin\/node<\/string>\s*<string>\/s\/dist\/cli\.js<\/string>\s*<string>serve<\/string>/);
    expect(text).toContain("<key>KeepAlive</key><true/>");
    expect(text).toContain("<string>/a&amp;b</string>");
  });

  it("keeps it running under systemd", () => {
    const text = systemdUnit(o);
    expect(text).toContain('ExecStart="/usr/bin/node" "/s/dist/cli.js" serve');
    expect(text).toContain("Restart=always");
    expect(text).toContain("WantedBy=default.target");
  });

  it("orders versions by number", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
  });
});

describe("up", () => {
  it("copies the server into its own folder and loads it", async () => {
    expect(await up(deps())).toEqual({ outcome: "started", version: "1.2.0" });
    const dir = path.join(home, ".local/share/den-edge/versions/1.2.0");
    expect(fs.existsSync(path.join(dir, "dist/cli.js"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "node_modules/yaml/package.json"))).toBe(true);
    expect(fs.readFileSync(plist(), "utf-8")).toContain(path.join(dir, "dist/cli.js"));
    expect(calls).toContainEqual(["launchctl", "bootstrap", "gui/501", plist()]);
  });

  it("replaces an older server, and leaves a newer or equal one alone", async () => {
    running = "1.3.0";
    expect(await up(deps())).toEqual({ outcome: "kept", version: "1.3.0" });
    running = "1.2.0";
    expect(await up(deps())).toEqual({ outcome: "running", version: "1.2.0" });
    expect(calls).toEqual([]);
    running = "1.1.0";
    expect(await up(deps())).toEqual({ outcome: "started", version: "1.2.0" });
    expect(calls).toContainEqual(["shutdown"]);
  });

  it("uses systemd on Linux", async () => {
    await up(deps({ platform: "linux" }));
    expect(fs.existsSync(path.join(home, ".config/systemd/user/den-edge.service"))).toBe(true);
    expect(calls).toContainEqual(["systemctl", "--user", "restart", "den-edge.service"]);
  });

  it("says when the server did not answer", async () => {
    await expect(up(deps({ running: async () => null }))).rejects.toMatchObject({ code: "internal" });
  });
});

describe("down", () => {
  it("unloads the service, so it stays stopped, and stops the proxy", async () => {
    await up(deps());
    fs.writeFileSync(path.join(home, ".local/share/den-edge/compose.yml"), "services: {}\n");
    calls = [];
    await down(deps());
    expect(calls[0]).toEqual(["launchctl", "bootout", "gui/501/com.den-edge.server"]);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(["docker", "compose", "down"]));
    expect(fs.existsSync(plist())).toBe(false);
  });
});
