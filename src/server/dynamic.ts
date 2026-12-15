import { createHash } from "crypto";
import * as yaml from "yaml";
import type { Domain, OwnedRoute } from "../api/types.js";
import { UPSTREAM_TRANSPORT } from "../edge/render.js";
import type { Certificate } from "./certs.js";

export interface DynamicInput {
  routes: OwnedRoute[];
  domainOf: (host: string) => Domain | undefined;
  proofs: Record<string, string>;
  certificates: Certificate[];
  httpsPort: number;
  upstreamIdleSeconds?: number;
}

const key = (prefix: string, value: string): string =>
  `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;

export function renderDynamic(input: DynamicInput): string {
  const routers: Record<string, unknown> = {};
  const services: Record<string, unknown> = {};
  const middlewares: Record<string, unknown> = {};
  let secure = false;
  for (const route of input.routes) {
    const domain = input.domainOf(route.host);
    const https = domain?.tls.strategy !== "none";
    secure ||= https;
    const name = key("route", route.host);
    const proof = route.set === null ? input.proofs[route.owner] : undefined;
    const proofName = proof ? key("proof", route.owner) : null;
    if (proofName)
      middlewares[proofName] = { headers: { customRequestHeaders: { "X-Den-Edge-Proof": proof } } };
    routers[name] = {
      entryPoints: [https ? "websecure" : "web"],
      rule: `Host(\`${route.host}\`)`,
      ...(proofName ? { middlewares: [proofName] } : {}),
      service: name,
      ...(https ? { tls: {} } : {}),
    };
    const url =
      "container" in route.to
        ? `http://${route.to.container}:${route.to.port}`
        : `http://host.docker.internal:${route.to.port}`;
    services[name] = { loadBalancer: { servers: [{ url }], serversTransport: UPSTREAM_TRANSPORT } };
  }
  if (secure) {
    const port = input.httpsPort === 443 ? {} : { port: String(input.httpsPort) };
    routers["to-https"] = {
      entryPoints: ["web"],
      rule: "PathPrefix(`/`)",
      priority: 1,
      middlewares: ["to-https"],
      service: "noop@internal",
    };
    middlewares["to-https"] = { redirectScheme: { scheme: "https", permanent: false, ...port } };
  }
  const files = input.certificates.map(({ name }) => ({
    certFile: `/etc/edge/certs/${name}.pem`,
    keyFile: `/etc/edge/certs/${name}-key.pem`,
  }));
  const stamp = input.certificates.map((c) => `${c.name} ${c.digest}`).join(", ");
  const http = {
    ...(Object.keys(routers).length ? { routers } : {}),
    ...(Object.keys(middlewares).length ? { middlewares } : {}),
    ...(Object.keys(services).length
      ? {
          services,
          serversTransports: {
            [UPSTREAM_TRANSPORT]: {
              forwardingTimeouts: { idleConnTimeout: `${input.upstreamIdleSeconds ?? 1}s` },
            },
          },
        }
      : {}),
  };
  return (
    `# Written by den-edge. Certificates: ${stamp || "none"}\n` +
    yaml.stringify({
      ...(Object.keys(http).length ? { http } : {}),
      ...(files.length ? { tls: { stores: { default: { defaultCertificate: files[0] } }, certificates: files } } : {}),
    })
  );
}
