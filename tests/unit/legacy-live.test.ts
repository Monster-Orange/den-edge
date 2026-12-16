import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { startServer } from "../../src/server/serve.js";
import { fakeDocker, type FakeDocker } from "./helpers/docker.js";

let dir: string;
let docker: FakeDocker;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-legacy-"));
  docker = fakeDocker(() => dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("the proxy's live folder", () => {
  it("loses the files an earlier edge manager wrote, and keeps the server's own", async () => {
    const server = await startServer({
      stateDir: dir,
      settingsFile: path.join(dir, "config.yml"),
      version: "1.0.0",
      exec: docker.exec,
      inUse: async () => false,
    });
    await server.close();
    const copy = docker.calls.find((c) => c[0] === "docker" && c[1] === "exec")!.join(" ");
    for (const old of ["000-den.yml", "edge.yml", "stack-*.yml"]) expect(copy).toContain(`/etc/edge/live/${old}`);
    expect(copy).toMatch(/rm -f [^;]*\/etc\/edge\/live\/000-den\.yml/);
    expect(copy).not.toMatch(/rm -f [^;]*routes\.yml/);
  });
});
