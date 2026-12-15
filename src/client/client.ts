import * as http from "http";
import { EdgeError, type EdgeErrorCode, type EdgeErrorDetail } from "../api/errors.js";
import { edgeSocket } from "../api/state.js";
import {
  API_VERSION,
  type Claim,
  type DenRequest,
  type EdgeStatus,
  type Lease,
  type OwnedRoute,
  type Route,
  type RouteState,
} from "../api/types.js";

export { EdgeError } from "../api/errors.js";
export { edgeSocket } from "../api/state.js";
export type * from "../api/types.js";

export interface EdgeClientOptions {
  socket?: string;
  timeoutMs?: number;
}

export type ServerStatus = EdgeStatus & {
  api: number;
  domains: { name: string; aliases: string[]; tls: string }[];
};

export type Applied = { applied: boolean; problem?: EdgeErrorCode };
export type Registration = Lease & Applied & { conflicts: string[] };

export function connectEdge(options: EdgeClientOptions = {}) {
  const socketPath = options.socket ?? edgeSocket();
  const timeout = options.timeoutMs ?? 30_000;

  const request = <T>(method: string, path: string, body?: unknown, token?: string): Promise<T> =>
    new Promise((resolve, reject) => {
      const headers = {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      };
      const req = http.request({ socketPath, method, path, headers, timeout, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          let answer: { error?: EdgeErrorDetail & { code: EdgeErrorCode } };
          try {
            answer = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
          } catch (e) {
            reject(e);
            return;
          }
          if (answer.error) reject(new EdgeError(answer.error.code, answer.error));
          else resolve(answer as T);
        });
      });
      req.on("socket", (s) => s.on("error", () => undefined));
      req.on("timeout", () => req.destroy(new Error(`no answer from ${socketPath}`)));
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });

  const seg = encodeURIComponent;
  const status = () => request<ServerStatus>("GET", "/v1/status");

  return {
    request,
    status,
    available: (): Promise<boolean> =>
      status().then(
        (s) => s.api === API_VERSION,
        () => false,
      ),
    async register(id: string, den: DenRequest, token?: string): Promise<Registration> {
      const conflicts: string[] = [];
      let body = den;
      for (;;) {
        try {
          const lease = await request<Lease & Applied>("PUT", `/v1/dens/${seg(id)}`, body, token);
          return { ...lease, conflicts };
        } catch (e) {
          if (!(e instanceof EdgeError) || e.code !== "domain_conflict" || conflicts.includes(e.host!)) throw e;
          conflicts.push(e.host!);
          body = {
            ...body,
            domains: body.domains.map((d) => (d.name === e.host ? { name: d.name, aliases: d.aliases } : d)),
          };
        }
      }
    },
    newPort: (id: string, reason: string, token: string) =>
      request<{ port: number } & Applied>("POST", `/v1/dens/${seg(id)}/port`, { reason }, token),
    release: (id: string, token: string) =>
      request<Applied>("DELETE", `/v1/dens/${seg(id)}`, undefined, token),
    putRoutes: (owner: string, set: string, routes: Route[], token?: string) =>
      request<{ urls: string[]; token?: string }>("PUT", `/v1/routes/${seg(owner)}/${seg(set)}`, { routes }, token),
    deleteRoutes: (owner: string, set: string, token: string) =>
      request<Applied>("DELETE", `/v1/routes/${seg(owner)}/${seg(set)}`, undefined, token),
    routes: async () =>
      (await request<{ routes: (OwnedRoute & { state: RouteState })[] }>("GET", "/v1/routes")).routes,
    claims: async () => (await request<{ claims: Claim[] }>("GET", "/v1/claims")).claims,
    releaseClaim: (host: string, token: string) =>
      request<Applied>("DELETE", `/v1/claims/${seg(host)}`, undefined, token),
  };
}

export type EdgeClient = ReturnType<typeof connectEdge>;
