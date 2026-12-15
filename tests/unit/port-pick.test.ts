import { afterEach, describe, expect, it } from "@jest/globals";
import * as net from "net";
import { ownAddresses, pickFreePort, portInUse } from "../../src/edge/port-pick.js";

const servers: net.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0))
    await new Promise((resolve) => s.close(resolve));
});

const listen = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    servers.push(s);
    s.listen(0, "127.0.0.1", () => resolve((s.address() as net.AddressInfo).port));
  });

describe("portInUse", () => {
  it("sees a listener on loopback", async () => {
    expect(await portInUse(await listen())).toBe(true);
  });
});

describe("pickFreePort", () => {
  it("skips taken and reserved ports", async () => {
    const taken = new Set([7800, 7802]);
    const inUse = async (p: number) => taken.has(p);
    expect(await pickFreePort({ start: 7800, reserved: [7801], inUse })).toBe(7803);
  });

  it("answers null when the span is full", async () => {
    expect(await pickFreePort({ start: 7800, span: 3, inUse: async () => true })).toBeNull();
  });

  it("reserves nothing unless asked", async () => {
    expect(await pickFreePort({ start: 7780, inUse: async () => false })).toBe(7780);
  });
});

describe("ownAddresses", () => {
  it("always has both loopbacks and drops link-local IPv6", () => {
    const out = ownAddresses({
      en0: [
        { family: "IPv6", address: "fe80::1" },
        { family: "IPv4", address: "192.0.2.4" },
      ] as never,
    });
    expect(out).toEqual(["127.0.0.1", "::1", "192.0.2.4"]);
  });
});
