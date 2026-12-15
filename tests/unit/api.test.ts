import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { createApiServer, listenApi } from "../../src/api/server.js";
import { adminToken, edgeSocket } from "../../src/api/state.js";
import { connectEdge } from "../../src/client/client.js";
import { openRegistry } from "../../src/registry/registry.js";
import { EdgeError } from "../../src/api/errors.js";

/* eslint-disable */
// TEMPORARY: find which socket raises write EPIPE on CI. Removed in the next commit.
const emitOf = net.Socket.prototype.emit;
(net.Socket.prototype as unknown as { emit: unknown }).emit = function (this: net.Socket, ev: string, ...a: unknown[]) {
  if (ev === "error") {
    const me = this as unknown as Record<string, unknown>;
    console.error(
      "TRACE socket error",
      JSON.stringify({
        test: expect.getState().currentTestName,
        message: String((a[0] as Error | undefined)?.message),
        side: me._httpMessage ? "client" : me.server ? "server" : "other",
        errorListeners: this.listenerCount("error"),
        bytesWritten: this.bytesWritten,
        destroyed: this.destroyed,
        path: (this as unknown as { _pendingData?: unknown })._pendingData ? "pending" : "none",
      }),
      new Error("emit site").stack,
    );
  }
  return (emitOf as (...x: unknown[]) => boolean).apply(this, [ev, ...a]);
};
process.on("uncaughtExceptionMonitor", (e, origin) => console.error("TRACE uncaught", origin, e.stack));
/* eslint-enable */

let dir: string;
let socket: string;
let server: net.Server;
let dockerUp: boolean;
let failure: Error | null;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-api-"));
  socket = path.join(dir, "api.sock");
  dockerUp = true;
  failure = null;
  server = createApiServer({
    registry: openRegistry({ stateDir: dir, inUse: async () => false }),
    adminToken: adminToken(dir),
    status: () => ({
      version: "0.0.0",
      container: "den-edge",
      stateDir: dir,
      https: true,
      publish: true,
      docker: dockerUp,
    }),
    apply: async () => {
      if (failure) throw failure;
      if (!dockerUp) throw new EdgeError("docker_down");
    },
  });
  await listenApi(server, socket);
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const den = {
  label: "one",
  root: "/srv/one",
  names: ["one"],
  domains: [{ name: "acme.localhost" }],
};
const route = { host: "shop.acme.localhost", to: { port: 3000 } };

describe("the local API", () => {
  it("listens on a socket only its user can open, and on no TCP port", () => {
    expect(fs.statSync(socket).mode & 0o777).toBe(0o600);
    expect(server.address()).toBe(socket);
  });

  it("answers status with api 1 and the domains", async () => {
    const edge = connectEdge({ socket });
    await edge.register("d1", den);
    expect(await edge.status()).toMatchObject({
      api: 1,
      version: "0.0.0",
      container: "den-edge",
      docker: true,
      domains: [{ name: "acme.localhost" }],
    });
    expect(await edge.available()).toBe(true);
    expect(await connectEdge({ socket: path.join(dir, "none.sock") }).available()).toBe(false);
  });

  it("registers a Den, moves its port and releases it through the client", async () => {
    const edge = connectEdge({ socket });
    const first = await edge.register("d1", den);
    expect(first.applied).toBe(true);
    expect(first.conflicts).toEqual([]);
    const { token } = first;
    const moved = await edge.newPort("d1", "held", token!);
    expect(moved.port).not.toBe(first.port);
    expect(await edge.claims()).toEqual([{ host: "one.acme.localhost", owner: "d1" }]);
    await edge.release("d1", token!);
    expect(await edge.claims()).toEqual([]);
  });

  it("carries the code, host and owner of a refusal", async () => {
    const edge = connectEdge({ socket });
    await edge.register("d1", den);
    await expect(edge.putRoutes("app", "web", [{ ...route, host: "one.acme.localhost" }])).rejects.toMatchObject({
      code: "name_taken",
      status: 409,
      host: "one.acme.localhost",
      owner: "d1",
    });
    await expect(edge.register("d1", den, "nope")).rejects.toMatchObject({
      code: "token_mismatch",
      status: 403,
    });
    await expect(edge.putRoutes("app", "web", [])).rejects.toMatchObject({
      code: "route_invalid",
      status: 422,
      reason: "no_routers",
    });
  });

  it("uses the certificate already there after domain_conflict, and says which", async () => {
    const edge = connectEdge({ socket });
    await edge.register("d1", { ...den, domains: [{ name: "acme.localhost", tls: { strategy: "none" } }] });
    const two = await edge.register("d2", {
      ...den,
      names: ["two"],
      domains: [{ name: "acme.localhost", tls: { strategy: "mkcert" } }],
    });
    expect(two.conflicts).toEqual(["acme.localhost"]);
    expect(two.urls).toEqual(["http://two.acme.localhost"]);
  });

  it("leases while Docker is down, and answers docker_down for routes it saved", async () => {
    const edge = connectEdge({ socket });
    dockerUp = false;
    const r = await edge.register("d1", den);
    expect(r.applied).toBe(false);
    expect(r.port).toBe(7800);
    const refused = await edge.putRoutes("app", "web", [route]).catch((e: EdgeError) => e);
    expect(refused).toMatchObject({ code: "docker_down", status: 503 });
    const { token } = refused as EdgeError;
    expect((await edge.routes()).map((x) => [x.owner, x.state])).toEqual([
      ["d1", "pending"],
      ["app", "pending"],
    ]);
    dockerUp = true;
    await edge.deleteRoutes("app", "web", token!);
    expect((await edge.routes()).map((x) => x.state)).toEqual(["applied"]);
  });

  it("keeps the lease and the token when applying fails for another reason", async () => {
    const edge = connectEdge({ socket });
    failure = new EdgeError("cert_failed", { host: "one.acme.localhost" });
    const r = await edge.register("d1", den);
    expect(r).toMatchObject({ applied: false, problem: "cert_failed", port: 7800 });
    const refused = await edge.putRoutes("app", "web", [route]).catch((e: EdgeError) => e);
    expect(refused).toMatchObject({ code: "cert_failed", status: 500, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    failure = new Error("boom");
    await expect(edge.release("d1", r.token!)).resolves.toMatchObject({ applied: false, problem: "internal" });
  });

  it("lets the admin token release a claim", async () => {
    const edge = connectEdge({ socket });
    await edge.register("d1", den);
    await edge.releaseClaim("one.acme.localhost", adminToken(dir));
    expect(await edge.claims()).toEqual([]);
    expect(fs.statSync(path.join(dir, "admin-token")).mode & 0o777).toBe(0o600);
  });

  it("answers not_found and bad_request by code", async () => {
    const edge = connectEdge({ socket });
    await expect(edge.request("GET", "/v1/nothing")).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(edge.request("PUT", "/v1/dens/d1", { label: 1 })).rejects.toMatchObject({
      code: "bad_request",
      status: 400,
    });
  });

  it("refuses a body over 1 MiB", async () => {
    const edge = connectEdge({ socket });
    await expect(edge.request("PUT", "/v1/dens/d1", { ...den, label: "x".repeat(16 * 1024 * 1024) })).rejects.toMatchObject({
      code: "bad_request",
      reason: "too_large",
    });
  });

  it("answers already_running to a second listener, and takes over a socket nobody holds", async () => {
    await expect(listenApi(net.createServer(), socket)).rejects.toMatchObject({ code: "already_running" });
    const stale = path.join(dir, "stale.sock");
    fs.writeFileSync(stale, "");
    const other = net.createServer();
    await listenApi(other, stale);
    await new Promise((resolve) => other.close(resolve));
  });

  it("finds the socket from DEN_EDGE_SOCKET, else in the state folder", () => {
    expect(edgeSocket({ DEN_EDGE_SOCKET: "/x/api.sock" })).toBe("/x/api.sock");
    expect(edgeSocket({})).toBe(path.join(os.homedir(), ".local/share/den-edge/api.sock"));
  });
});
