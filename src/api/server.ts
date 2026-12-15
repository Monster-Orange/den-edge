import { timingSafeEqual } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import type { Auth, Registry } from "../registry/registry.js";
import { EdgeError } from "./errors.js";
import { API_VERSION, type EdgeStatus, type RouteState } from "./types.js";

const MAX_BODY = 1024 * 1024;
const MAX_DRAIN = 64 * 1024 * 1024;

export interface ApiOptions {
  registry: Registry;
  adminToken: string;
  status: () => EdgeStatus | Promise<EdgeStatus>;
  apply: () => Promise<void>;
  shutdown?: () => void;
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY) chunks.push(chunk as Buffer);
    else if (size > MAX_DRAIN) req.destroy();
  }
  if (size > MAX_BODY) throw new EdgeError("bad_request", { reason: "too_large" });
  if (!chunks.length) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw new EdgeError("bad_request", { reason: "unparsable" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new EdgeError("bad_request", { reason: "body" });
  return body as Record<string, unknown>;
}

export type ApiServer = http.Server & {
  refresh: () => Promise<{ applied: boolean; problem?: string }>;
};

export function createApiServer(options: ApiOptions): ApiServer {
  const { registry } = options;
  let pending = true;
  let generation = 0;

  const apply = async (): Promise<EdgeError | null> => {
    const mine = ++generation;
    pending = true;
    try {
      await options.apply();
    } catch (e) {
      if (e instanceof EdgeError) return e;
      console.error(e);
      return new EdgeError("internal");
    }
    if (mine === generation) pending = false;
    return null;
  };

  const applied = async (): Promise<{ applied: boolean; problem?: string }> => {
    const problem = await apply();
    return problem ? { applied: false, problem: problem.code } : { applied: true };
  };

  const authOf = (req: http.IncomingMessage): Auth => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return {};
    const a = Buffer.from(token);
    const b = Buffer.from(options.adminToken);
    return { token, admin: a.length === b.length && timingSafeEqual(a, b) };
  };

  const handle = async (req: http.IncomingMessage): Promise<unknown> => {
    let parts: string[];
    try {
      parts = new URL(req.url ?? "/", "http://edge").pathname.split("/").slice(1).map(decodeURIComponent);
    } catch {
      throw new EdgeError("bad_request", { reason: "path" });
    }
    const [version, kind, id, sub] = parts;
    const call = `${req.method} ${[kind, id && ":", sub && (kind === "dens" ? sub : ":")].filter(Boolean).join("/")}`;
    if (version !== "v1" || parts.length > 4) throw new EdgeError("not_found");
    const auth = authOf(req);
    switch (call) {
      case "GET status": {
        const domains = registry.domains().map(({ name, aliases, tls }) => ({ name, aliases, tls: tls.strategy }));
        return { api: API_VERSION, ...(await options.status()), domains };
      }
      case "GET routes": {
        const state: RouteState = pending ? "pending" : "applied";
        return { routes: registry.routes().map((r) => ({ ...r, state })) };
      }
      case "POST shutdown":
        if (!auth.admin || !options.shutdown) throw new EdgeError("token_mismatch");
        setImmediate(options.shutdown);
        return {};
      case "GET claims":
        return { claims: registry.claims() };
      case "PUT dens/:": {
        const lease = await registry.registerDen(id!, await readBody(req), auth);
        return { ...lease, ...(await applied()) };
      }
      case "POST dens/:/port": {
        const { reason } = await readBody(req);
        if (typeof reason !== "string") throw new EdgeError("bad_request", { reason: "reason" });
        const moved = await registry.newPort(id!, auth);
        return { ...moved, ...(await applied()) };
      }
      case "DELETE dens/:":
        await registry.releaseDen(id!, auth);
        return applied();
      case "PUT routes/:/:": {
        const { routes } = await readBody(req);
        const saved = await registry.putRoutes(id!, sub!, routes, auth);
        const problem = await apply();
        if (problem) throw new EdgeError(problem.code, { host: problem.host, owner: id, token: saved.token });
        return saved;
      }
      case "DELETE routes/:/:":
        await registry.deleteRoutes(id!, sub!, auth);
        return applied();
      case "DELETE claims/:":
        await registry.releaseClaim(id!, auth);
        return applied();
      default:
        throw new EdgeError("not_found");
    }
  };

  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    handle(req).then(
      (body) => send(200, body),
      (e: unknown) => {
        if (!(e instanceof EdgeError)) console.error(e);
        const error = e instanceof EdgeError ? e : new EdgeError("internal");
        send(error.status, error.body());
      },
    );
  });
  return Object.assign(server, { refresh: applied });
}

const answers = (socket: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });

export async function listenApi(server: net.Server, socket: string): Promise<void> {
  if (await answers(socket)) throw new EdgeError("already_running");
  fs.rmSync(socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => {
      server.off("error", reject);
      resolve();
    });
  });
  fs.chmodSync(socket, 0o600);
}
