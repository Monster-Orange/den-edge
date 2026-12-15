import { describe, expect, it } from "@jest/globals";
import { commandServesApi, durationMs, parseEdgeArgs } from "../../src/edge/edge-args.js";

describe("parseEdgeArgs", () => {
  it("keeps allowed flags and drops the ones the edge owns", () => {
    expect(
      parseEdgeArgs([
        "--accesslog=true",
        "--entrypoints.web.forwardedheaders.insecure=true",
      ]),
    ).toEqual({
      keep: ["--accesslog=true"],
      dropped: ["--entrypoints.web.forwardedheaders.insecure=true"],
    });
  });
  it.each([["--api.insecure=true"], ["--providers.docker=true"], ["nope"], ["--log.level=DEBUG"]])(
    "refuses %s",
    (flag) => {
      expect(() => parseEdgeArgs([flag])).toThrow("edge.args");
    },
  );
  it("reads durations and spots an API flag", () => {
    expect(durationMs("1m30s")).toBe(90_000);
    expect(durationMs("soon")).toBeNull();
    expect(commandServesApi(["--api.insecure=true"])).toBe(true);
    expect(commandServesApi(["--accesslog=true"])).toBe(false);
  });
});
