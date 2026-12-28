import { describe, expect, it } from "@jest/globals";
import * as yaml from "yaml";
import {
  droppedEdgeArgs,
  EDGE_FORWARDED_TRUSTED_IPS,
  edgeCommand,
  edgeCommandDrift,
  renderEdgeCompose,
} from "../../src/edge/render.js";
import type { EdgeConfig } from "../../src/edge/types.js";
import { edgeConfig } from "./helpers/config.js";

const edge = edgeConfig();
const command = (cfg: EdgeConfig): string[] =>
  yaml.parse(renderEdgeCompose(cfg)).services.edge.command as string[];
const TRUST = EDGE_FORWARDED_TRUSTED_IPS.join(",");

describe("the edge's forwarded-header trust", () => {
  it("is its own networks and loopback, on every entrypoint; never insecure", () => {
    expect(EDGE_FORWARDED_TRUSTED_IPS).toEqual([
      "127.0.0.1/32",
      "::1/128",
      "172.16.0.0/12",
      "192.168.65.0/24",
    ]);
    const c = command(edge);
    expect(c).toContain(
      `--entrypoints.web.forwardedHeaders.trustedIPs=${TRUST}`,
    );
    expect(c).toContain(
      `--entrypoints.websecure.forwardedHeaders.trustedIPs=${TRUST}`,
    );
    expect(c.filter((a) => /insecure/i.test(a))).toEqual([]);
    expect(c.filter((a) => /proxyProtocol/.test(a))).toEqual([]);
    const plain = command(edgeConfig({ tls: { strategy: "none" } }));
    expect(plain.filter((a) => /forwardedHeaders/.test(a))).toEqual([
      `--entrypoints.web.forwardedHeaders.trustedIPs=${TRUST}`,
    ]);
  });

  it("drops an args entry that sets the trust", () => {
    const args = [
      "--accesslog=true",
      "--entrypoints.web.forwardedHeaders.insecure=true",
      "--entrypoints.websecure.forwardedHeaders.insecure=true",
      "--entrypoints.websecure.forwardedHeaders.trustedIPs=0.0.0.0/0",
      "--entrypoints.websecure.proxyProtocol.insecure=true",
    ];
    const cfg = edgeConfig({ args });
    expect(droppedEdgeArgs(cfg)).toEqual(args.slice(1));
    const c = command(cfg);
    expect(c).toContain("--accesslog=true");
    expect(c.filter((a) => /insecure|0\.0\.0\.0/.test(a))).toEqual([]);
  });
});

describe("the PROXY protocol from a trusted front proxy", () => {
  it("is turned on for every entrypoint by a trusted list", () => {
    const c = command(
      edgeConfig({ proxyProtocolTrustedIps: ["172.18.0.5", "10.9.0.0/16"] }),
    );
    for (const entrypoint of ["web", "websecure"])
      expect(c).toContain(
        `--entrypoints.${entrypoint}.proxyProtocol.trustedIPs=172.18.0.5,10.9.0.0/16`,
      );
  });
});

describe("drift between a running edge and its settings", () => {
  it("names the trust when a running edge trusts everyone", () => {
    const old = [
      "--entrypoints.web.address=:80",
      "--entrypoints.websecure.address=:443",
      "--providers.file.directory=/etc/edge/live",
      "--providers.file.watch=true",
      "--api.dashboard=true",
      "--ping=true",
      "--log.level=WARN",
      "--entrypoints.websecure.forwardedHeaders.insecure=true",
    ];
    expect(edgeCommandDrift(old, edgeCommand(edge))).toEqual([
      "forwarded-header trust",
      "upstream idle limit",
      "request read limit",
      "API off",
    ]);
  });

  it("names the PROXY protocol, or another change", () => {
    const pp = edgeConfig({ proxyProtocolTrustedIps: ["172.18.0.5"] });
    expect(edgeCommandDrift(edgeCommand(edge), edgeCommand(pp))).toEqual([
      "PROXY protocol",
    ]);
    expect(
      edgeCommandDrift(
        edgeCommand(edge),
        edgeCommand(edgeConfig({ args: ["--accesslog=true"] })),
      ),
    ).toEqual(["its command"]);
  });

  it("is empty when nothing changed or nothing runs", () => {
    expect(edgeCommandDrift(edgeCommand(edge), edgeCommand(edge))).toEqual([]);
    expect(edgeCommandDrift(null, edgeCommand(edge))).toEqual([]);
  });
});
