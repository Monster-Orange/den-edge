import { describe, expect, it } from "@jest/globals";
import {
  edgeSpecChanges,
  edgeUpOutcome,
  parseEdgeInspect,
  renderedEdgeSpec,
} from "../../src/edge/spec.js";
import { edgeConfig } from "./helpers/config.js";

const spec = renderedEdgeSpec(edgeConfig(), "/tmp/acme/edge");

describe("renderedEdgeSpec", () => {
  it("publishes 80 and 443 and mounts its routes and certificates", () => {
    expect(spec.ports).toEqual({ "80": "80", "443": "443" });
    expect(spec.mounts["/etc/edge/dynamic"]).toBe("/tmp/acme/edge/dynamic");
    expect(spec.mounts["/etc/edge/certs"]).toBe("/tmp/acme/edge/certs");
    expect(spec.networks).toEqual(["acme-edge"]);
  });
});

describe("edgeSpecChanges", () => {
  it("is empty for the same spec and names what differs", () => {
    expect(edgeSpecChanges(spec, spec)).toEqual([]);
    const changed = renderedEdgeSpec(edgeConfig({ ports: null }), "/tmp/acme/edge");
    expect(edgeSpecChanges(spec, changed).map((c) => c.field)).toEqual(["port 443", "port 80"]);
  });
});

describe("parseEdgeInspect and edgeUpOutcome", () => {
  const inspect = (id: string, startedAt: string) =>
    parseEdgeInspect(
      JSON.stringify([{ Id: id, State: { Status: "running", StartedAt: startedAt }, Config: { Image: "t" } }]),
    );
  const t = { began: 1_000, ended: 3_000 };

  it("answers null for something that is not a container", () => {
    expect(parseEdgeInspect("nope")).toBeNull();
    expect(parseEdgeInspect("[]")).toBeNull();
  });
  it("tells a start from no change and from a recreate", () => {
    const a = inspect("a", "1970-01-01T00:00:00.000Z");
    expect(edgeUpOutcome(null, a, [], t).kind).toBe("started");
    expect(edgeUpOutcome(a, a, [], t).kind).toBe("current");
    expect(edgeUpOutcome(a, inspect("b", "1970-01-01T00:00:02.000Z"), [], t)).toMatchObject({
      kind: "recreated",
      downSeconds: 1,
    });
  });
});
