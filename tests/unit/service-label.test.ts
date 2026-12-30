import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { readServiceLabel, readSettings, SettingsError } from "../../src/server/settings.js";
import { down, up, type ServiceDeps } from "../../src/service/manage.js";

let home: string;
let calls: string[][];
let running: string | null;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "edge-label-"));
  for (const d of ["pkg/dist", "pkg/node_modules/yaml"]) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, "pkg/package.json"), '{"version":"1.2.0"}');
  fs.writeFileSync(path.join(home, "pkg/dist/cli.js"), "");
  calls = [];
  running = null;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const deps = (over: Partial<ServiceDeps> = {}): ServiceDeps => ({
  platform: "darwin",
  home,
  uid: 501,
  node: "/usr/bin/node",
  path: "/usr/bin",
  packageDir: path.join(home, "pkg"),
  yamlDir: path.join(home, "pkg/node_modules/yaml"),
  version: "1.2.0",
  exec: (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "bootstrap") running = "1.2.0";
    return { code: 0, out: "", err: "" };
  },
  running: async () => running,
  shutdown: async () => void (running = null),
  waitMs: 200,
  ...over,
});
const agent = (label: string) => path.join(home, "Library/LaunchAgents", `${label}.plist`);
const settings = (text: string) => {
  const file = path.join(home, "config.yml");
  fs.writeFileSync(file, text);
  return file;
};

describe("the launchd label", () => {
  it("is a setting, unset by default", () => {
    expect(readSettings(settings("{}")).serviceLabel).toBeUndefined();
    expect(readSettings(settings("service_label: com.acme.edge-trial")).serviceLabel).toBe("com.acme.edge-trial");
  });

  it.each(["a b", "a/b", "../a", "", "7", "[a]"])("refuses %j", (value) => {
    const read = () => readSettings(settings(`service_label: ${value === "7" ? 7 : JSON.stringify(value)}`));
    expect(read).toThrow(SettingsError);
    expect(read).toThrow(expect.objectContaining({ key: "service_label" }));
  });

  it("names the plist and the jobs that up and down touch, and no other", async () => {
    await up(deps({ label: "com.acme.edge-trial" }));
    expect(fs.readFileSync(agent("com.acme.edge-trial"), "utf-8")).toContain("<string>com.acme.edge-trial</string>");
    expect(fs.existsSync(agent("com.den-edge.server"))).toBe(false);
    await down(deps({ label: "com.acme.edge-trial" }));
    expect(fs.existsSync(agent("com.acme.edge-trial"))).toBe(false);
    const launchctl = calls.filter((c) => c[0] === "launchctl").map((c) => c.join(" "));
    expect(launchctl.filter((c) => c.includes("bootout"))).toEqual([
      "launchctl bootout gui/501/com.acme.edge-trial",
      "launchctl bootout gui/501/com.acme.edge-trial",
    ]);
  });

  it("stays com.den-edge.server without the setting", async () => {
    await up(deps());
    expect(fs.existsSync(agent("com.den-edge.server"))).toBe(true);
    expect(calls).toContainEqual(["launchctl", "bootout", "gui/501/com.den-edge.server"]);
  });
});

describe("the launchd job's home", () => {
  it("is the one that ran up, so the server reads the same folders", async () => {
    await up(deps());
    expect(fs.readFileSync(agent("com.den-edge.server"), "utf-8")).toContain(`<key>HOME</key><string>${home}</string>`);
  });
});

describe("the label that up and down read", () => {
  it.each([
    "service_label: com.acme.edge-trial\nports: nonsense",
    "service_label: com.acme.edge-trial\nno_such_setting: 1",
    "service_label: com.acme.edge-trial\nports: [unclosed",
  ])("is found whatever else is wrong: %j", (text) => {
    expect(readServiceLabel(settings(text))).toBe("com.acme.edge-trial");
  });

  it("is unset without a file, without the setting, or when a broken file doesn't name it", () => {
    expect(readServiceLabel(path.join(home, "none.yml"))).toBeUndefined();
    expect(readServiceLabel(settings("ports: nonsense"))).toBeUndefined();
    expect(readServiceLabel(settings("ports: [unclosed"))).toBeUndefined();
  });

  it("refuses a bad label, so down never falls back to another edge's job", () => {
    expect(() => readServiceLabel(settings("service_label: a b"))).toThrow(
      expect.objectContaining({ key: "service_label" }),
    );
  });
});
