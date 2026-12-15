import { afterEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  assertCaUsable,
  edgeTlsWarnings,
  servesHttps,
  tlsStrategyFor,
  tlsStrategyIds,
  tlsYaml,
} from "../../src/edge/tls.js";
import { edgeConfig } from "./helpers/config.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "den-edge-tls-"));
  dirs.push(d);
  return d;
};

describe("certificate strategies", () => {
  it("registers none, mkcert and files", () => {
    expect([...tlsStrategyIds()].sort()).toEqual(["files", "mkcert", "none"]);
  });
  it("none serves no HTTPS and issues nothing", () => {
    const cfg = edgeConfig({ tls: { strategy: "none" } });
    expect(servesHttps(cfg)).toBe(false);
    expect(tlsStrategyFor(cfg).capabilities.ensure(cfg).kind).toBe("none");
  });
  it("files leaves the certificate to included config", () => {
    const cfg = edgeConfig({ tls: { strategy: "files", ca: null } });
    expect(tlsStrategyFor(cfg).capabilities.ensure(cfg).kind).toBe("dynamic");
  });
  it("mkcert reuses a certificate whose names have not changed", () => {
    const stateDir = tmp();
    const certs = path.join(stateDir, "certs");
    fs.mkdirSync(certs);
    fs.writeFileSync(path.join(certs, "edge.pem"), "cert");
    fs.writeFileSync(path.join(certs, "names.txt"), "acme.localhost\n*.acme.localhost");
    const cfg = edgeConfig({ stateDir });
    expect(tlsStrategyFor(cfg).capabilities.ensure(cfg)).toMatchObject({ kind: "cert", issued: false });
  });
  it("never creates a CA in a shared CA folder", () => {
    const ca = tmp();
    const cfg = edgeConfig({ tls: { strategy: "mkcert", ca } });
    expect(() => assertCaUsable(cfg)).toThrow("rootCA.pem");
    expect(fs.readdirSync(ca)).toEqual([]);
  });
  it("writes the setting back and warns on legacy keys", () => {
    expect(tlsYaml({ strategy: "none" })).toBe("tls: none");
    expect(edgeTlsWarnings(edgeConfig({ tlsFrom: "explicit" }))).toEqual([]);
    expect(edgeTlsWarnings(edgeConfig({ tlsFrom: "legacy" }))).toHaveLength(1);
  });
});
