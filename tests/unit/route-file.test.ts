import { afterEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  RouteFileError,
  routeFileNameClash,
  routeFileProblem,
} from "../../src/edge/route-file.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const router = (name: string, service: string) =>
  `http:\n  routers:\n    ${name}:\n      service: ${service}\n  services:\n    web:\n      loadBalancer: {}\n`;

describe("routeFileProblem", () => {
  it.each([
    ["unparsable", "http: [\n"],
    ["no_routers", "http:\n  routers: {}\n"],
    ["no_services", "http:\n  routers:\n    a:\n      service: noop@internal\n  services: {}\n"],
    ["unknown_service", "http:\n  routers:\n    a:\n      service: b\n"],
  ])("answers %s", (code, text) => {
    expect(routeFileProblem(text)?.code).toBe(code);
  });

  it("passes a file with no http section and a good one", () => {
    expect(routeFileProblem("tls: {}\n")).toBeNull();
    expect(routeFileProblem(router("a", "web"))).toBeNull();
    expect(routeFileProblem(router("a", "api@internal"))).toBeNull();
  });

  it("carries the code on the refusal", () => {
    expect(new RouteFileError("edge_routes.no_routers", "x", "y").code).toBe(
      "edge_routes.no_routers",
    );
  });
});

describe("routeFileNameClash", () => {
  it("finds a router another file defines, and skips its own file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "den-edge-clash-"));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, "one.yml"), router("a", "web"));
    expect(routeFileNameClash(router("a", "web"), dir, "two.yml")?.code).toBe(
      "name_taken",
    );
    expect(routeFileNameClash(router("a", "web"), dir, "one.yml")).toBeNull();
  });

  it("is quiet when the folder is missing", () => {
    expect(routeFileNameClash(router("a", "web"), "/no/such/dir", "a.yml")).toBeNull();
  });
});
