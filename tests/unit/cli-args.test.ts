import { describe, expect, it } from "@jest/globals";
import { USAGE, quick } from "../../src/cli-args.js";

describe("the answers that need no server", () => {
  it.each([["--version"], ["-v"], ["version"]])("%s prints the version and succeeds", (arg) => {
    expect(quick([arg], "1.2.3")).toEqual({ out: "1.2.3", code: 0 });
  });

  it.each([["--help"], ["-h"], ["help"]])("%s prints the usage on stdout and succeeds", (arg) => {
    expect(quick([arg], "1.2.3")).toEqual({ out: USAGE, code: 0 });
  });

  it.each([[[]], [["status"]], [["release", "x"]], [["nonsense"]]])("%j is left to the commands", (args) => {
    expect(quick(args, "1.2.3")).toBeNull();
  });

  it("lists --version and --help in the usage", () => {
    expect(USAGE).toContain("--version");
    expect(USAGE).toContain("--help");
  });
});
