import { describe, expect, it } from "@jest/globals";
import { edgeCommand, edgeCommandDrift } from "../../src/edge/render.js";
import type { EdgeConfig } from "../../src/edge/types.js";
import { edgeConfig } from "./helpers/config.js";

const flag = (ep: string, v = "600s") => `--entrypoints.${ep}.transport.respondingTimeouts.readTimeout=${v}`;
const reads = (c: string[]) => c.filter((a) => /readtimeout/i.test(a));
const cmd = (over: Partial<EdgeConfig> = {}) => edgeCommand(edgeConfig(over));

describe("issue 3459: the edge's limit on reading a request", () => {
  it("is 600s on web and websecure when edge.args says nothing", () => {
    expect(reads(cmd())).toEqual([flag("web"), flag("websecure")]);
    expect(reads(cmd({ tls: { strategy: "none" } }))).toEqual([flag("web")]);
  });

  it("is edge.args' for the entrypoint it names, once, and 600s for the other", () => {
    expect(reads(cmd({ args: [flag("web", "90s")] }))).toEqual([flag("websecure"), flag("web", "90s")]);
    const spaced = ["-entryPoints.websecure.transport.respondingtimeouts.readtimeout", "2m"];
    const c = cmd({ args: spaced });
    expect(reads(c)).toEqual([flag("web"), spaced[0]]);
    expect(c.slice(-2)).toEqual(spaced);
  });

  it("is named when a running edge lacks it", () => {
    const old = cmd().filter((a) => !/readtimeout/i.test(a));
    expect(edgeCommandDrift(old, cmd())).toEqual(["request read limit"]);
  });
});
