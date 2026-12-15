import * as fs from "fs";
import { spawnSync } from "child_process";
import type { Exec } from "../../../src/server/exec-type.js";

export interface FakeDocker {
  exec: Exec;
  calls: string[][];
  up: boolean;
  running: boolean;
  label: string | null;
  synced: string;
  files: Record<string, string>;
  mkcertFails: string[];
  caRoots: (string | undefined)[];
  failUps: number;
  missingNetworks: string[];
}

export function fakeDocker(stateDir: () => string): FakeDocker {
  const ok = (out = "") => ({ code: 0, out, err: "" });
  const fail = (err: string) => ({ code: 1, out: "", err });
  const fake: FakeDocker = {
    calls: [],
    up: true,
    running: false,
    label: null,
    synced: "",
    files: {},
    mkcertFails: [],
    caRoots: [],
    failUps: 0,
    missingNetworks: [],
    exec: (cmd, args, opts) => {
      fake.calls.push([cmd, ...args]);
      if (cmd === "mkcert") {
        fake.caRoots.push(opts?.env?.CAROOT);
        if (args.some((a) => fake.mkcertFails.includes(a))) return fail("no");
        const at = (flag: string) => args[args.indexOf(flag) + 1]!;
        if (args.includes("-cert-file")) {
          fs.writeFileSync(at("-cert-file"), `cert ${args.slice(4).join(" ")}`);
          fs.writeFileSync(at("-key-file"), "key");
        }
        return ok();
      }
      if (!fake.up) return fail("Cannot connect to the Docker daemon");
      if (args[0] === "network" && args[1] === "inspect" && fake.missingNetworks.includes(args[2]!)) return fail("not found");
      if (args[0] === "compose" && args.includes("up") && fake.failUps > 0) {
        fake.failUps--;
        return fail("pull failed");
      }
      if (args[0] === "inspect") {
        if (!fake.running) return fail("No such object");
        return ok(args.join(" ").includes("Labels") ? (fake.label ?? stateDir()) : "true");
      }
      if (args[0] === "compose") fake.running = args.includes("up");
      if (args[0] === "exec") {
        const archive = opts?.input as Buffer;
        const listed = spawnSync("tar", ["-tf", "-"], { input: archive }).stdout.toString().split("\n").filter(Boolean);
        const read = (name: string): string =>
          spawnSync("tar", ["-xOf", "-", name], { input: archive, maxBuffer: 64 * 1024 * 1024 }).stdout.toString();
        fake.synced = read("routes.yml");
        fake.files = Object.fromEntries(listed.filter((f) => f.endsWith(".yml")).map((f) => [f, read(f)]));
      }
      return ok();
    },
  };
  return fake;
}
