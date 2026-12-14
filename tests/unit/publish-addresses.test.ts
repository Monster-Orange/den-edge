import { describe, expect, it } from "@jest/globals";
import {
  boundPort,
  parsePublishAddresses,
  portText,
} from "../../src/edge/publish-addresses.js";

describe("parsePublishAddresses", () => {
  it("takes IPv4 and bracketed IPv6, once each", () => {
    expect(parsePublishAddresses(["127.0.0.1", "[::1]", "127.0.0.1"])).toEqual(["127.0.0.1", "::1"]);
  });
  it("is undefined when unset", () => {
    expect(parsePublishAddresses(undefined)).toBeUndefined();
  });
  it.each([[[]], [["localhost"]], [["::1"]], ["127.0.0.1"]])("refuses %j", (bad) => {
    expect(() => parsePublishAddresses(bad)).toThrow("publish_addresses");
  });
});

describe("boundPort and portText", () => {
  it("names each address a port is bound to", () => {
    expect(boundPort([{ HostPort: "443" }])).toBe("443");
    expect(boundPort([{ HostIp: "127.0.0.1", HostPort: "443" }])).toBe("127.0.0.1:443");
    expect(boundPort([])).toBeNull();
    expect(portText(["::1"], 80)).toBe("[::1]:80");
  });
});
