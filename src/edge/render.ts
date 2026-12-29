import { createHash } from "crypto";
import * as yaml from "yaml";
import { API_FLAG, parseEdgeArgs, readTimeoutArgs } from "./edge-args.js";
import { hostPort } from "./publish-addresses.js";
import type { EdgeConfig } from "./types.js";

export { commandServesApi } from "./edge-args.js";

const DOMAIN_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function assertDomain(d: string): void {
  if (!DOMAIN_RE.test(d)) throw new Error(`"${d}" is not a valid domain`);
}

function slug(s: string): string {
  return s.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
}

export const EDGE_LIVE_DIR = "/etc/edge/live";

export function edgeNames(org: string) {
  const s = slug(org);
  return {
    container: `${s}-edge`,
    network: `${s}-edge`,
    project: `${s}-edge`,
    live: `${s}-edge-live`,
  };
}

export function routeHost(name: string, domain: string): string {
  return `${name}.${domain}`;
}

export function edgeDomains(cfg: EdgeConfig): string[] {
  return [...new Set([cfg.domain, ...(cfg.aliases ?? [])])];
}

function hostRule(name: string, cfg: EdgeConfig): string {
  return edgeDomains(cfg)
    .map((d) => `Host(\`${routeHost(name, d)}\`)`)
    .join(" || ");
}

export function edgeHttps(cfg: EdgeConfig): boolean {
  return cfg.tls.strategy !== "none";
}

export function routeEntryPoint(cfg: EdgeConfig): "web" | "websecure" {
  return edgeHttps(cfg) ? "websecure" : "web";
}

export function routerTls(cfg: EdgeConfig): { tls?: Record<string, never> } {
  return edgeHttps(cfg) ? { tls: {} } : {};
}

export function routeUrl(
  name: string,
  cfg: EdgeConfig,
  domain = cfg.domain,
): string {
  if (!edgeHttps(cfg)) {
    const h = cfg.ports?.http ?? 80;
    return `http://${routeHost(name, domain)}${h === 80 ? "" : `:${h}`}`;
  }
  const p = cfg.ports?.https ?? 443;
  return `https://${routeHost(name, domain)}${p === 443 ? "" : `:${p}`}`;
}

export function webRouteHosts(
  cfg: EdgeConfig,
  ports: ReadonlySet<number>,
): { host: string; url: string }[] {
  return webRouteFindings(cfg, ports).map(({ host, url }) => ({ host, url }));
}

export function webRouteFindings(
  cfg: EdgeConfig,
  ports: ReadonlySet<number>,
): { host: string; url: string; named: boolean }[] {
  const named = new Set(cfg.namedRoutes ?? []);
  return webRouteNames(cfg, ports).flatMap((name) =>
    edgeDomains(cfg).map((d) => ({
      host: routeHost(name, d).toLowerCase(),
      url: routeUrl(name, cfg, d),
      named: named.has(name),
    })),
  );
}

export function webRouteNames(
  cfg: EdgeConfig,
  ports: ReadonlySet<number>,
): string[] {
  return Object.entries(cfg.routes)
    .filter(([, upstream]) => {
      try {
        const u = new URL(upstream);
        return (
          ports.has(Number(u.port || (u.protocol === "https:" ? 443 : 80))) &&
          ["host.docker.internal", "localhost", "127.0.0.1"].includes(
            u.hostname,
          )
        );
      } catch {
        return false;
      }
    })
    .map(([name]) => name);
}

export const EDGE_PROOF_MIDDLEWARE_PREFIX = "den-edge-proof";

export function edgeProofMiddleware(proof: string): string {
  const h = createHash("sha256")
    .update(`den-edge-proof-name\n${proof}`)
    .digest("hex");
  return `${EDGE_PROOF_MIDDLEWARE_PREFIX}-${h.slice(0, 32)}`;
}

export interface EdgeProofRender {
  proof: string;
  ports: ReadonlySet<number>;
}

export function certNames(cfg: EdgeConfig): string[] {
  const zones = [...cfg.workspaces, ...(cfg.subzones ?? [])];
  const routeZones = Object.keys(cfg.routes)
    .filter((n) => n.includes("."))
    .map((n) => n.slice(n.indexOf(".") + 1))
    .filter((z, i, all) => !zones.includes(z) && all.indexOf(z) === i);
  return edgeDomains(cfg).flatMap((d) => [
    d,
    `*.${d}`,
    ...[...zones, ...routeZones].map((z) => `*.${z}.${d}`),
  ]);
}

export const UPSTREAM_TRANSPORT = "den-upstream";

export function renderEdgeDynamic(
  cfg: EdgeConfig,
  den?: EdgeProofRender,
): string {
  const proved = new Set(den ? webRouteNames(cfg, den.ports) : []);
  const proofMw = den ? edgeProofMiddleware(den.proof) : "";
  const httpsPort = cfg.ports?.https ?? 443;
  const redirectPort = httpsPort !== 443 ? { port: String(httpsPort) } : {};
  const https = edgeHttps(cfg);
  const redirect = https && cfg.httpsRedirect;
  const entryPoints = () => [routeEntryPoint(cfg)];
  const routers: Record<string, unknown> = {
    ...(redirect
      ? {
          "to-https": {
            entryPoints: ["web"],
            rule: "PathPrefix(`/`)",
            priority: 1,
            middlewares: ["to-https"],
            service: "noop@internal",
          },
        }
      : {}),
  };
  const services: Record<string, unknown> = {};
  for (const [name, url] of Object.entries(cfg.routes).sort()) {
    if (name === "edge") throw new Error(`route name "edge" is reserved`);
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(name))
      throw new Error(
        `route name "${name}" must be lowercase letters, digits, dots or dashes`,
      );
    const key = `route-${slug(name)}`;
    routers[key] = {
      entryPoints: entryPoints(),
      rule: hostRule(name, cfg),
      ...(proved.has(name) ? { middlewares: [proofMw] } : {}),
      service: key,
      ...routerTls(cfg),
    };
    services[key] = {
      loadBalancer: {
        servers: [{ url }],
        serversTransport: UPSTREAM_TRANSPORT,
      },
    };
  }
  const cert = {
    certFile: "/etc/edge/certs/edge.pem",
    keyFile: "/etc/edge/certs/edge-key.pem",
  };
  return (
    "# Generated by `edge up` — edit config, not this file.\n" +
    yaml.stringify({
      ...(Object.keys(routers).length
        ? {
            http: {
              routers,
              ...(redirect || proved.size
                ? {
                    middlewares: {
                      ...(redirect
                        ? {
                            "to-https": {
                              redirectScheme: {
                                scheme: "https",
                                permanent: false,
                                ...redirectPort,
                              },
                            },
                          }
                        : {}),
                      ...(proved.size && den
                        ? {
                            [proofMw]: {
                              headers: {
                                customRequestHeaders: {
                                  "X-Den-Edge-Proof": den.proof,
                                },
                              },
                            },
                          }
                        : {}),
                    },
                  }
                : {}),
              ...(Object.keys(services).length
                ? {
                    services,
                    serversTransports: {
                      [UPSTREAM_TRANSPORT]: {
                        forwardingTimeouts: {
                          idleConnTimeout: `${cfg.upstreamIdleSeconds ?? 1}s`,
                        },
                      },
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(cfg.tls.strategy === "mkcert"
        ? {
            tls: {
              stores: { default: { defaultCertificate: cert } },
              certificates: [cert],
            },
          }
        : {}),
    })
  );
}

export function dockerProxyName(org: string): string {
  return `${edgeNames(org).container}-docker`;
}

export const EDGE_ROOT_LABEL = "den.edge.root";
export const EDGE_ORG_LABEL = "den.edge.org";

export const EDGE_FORWARDED_TRUSTED_IPS: readonly string[] = [
  "127.0.0.1/32",
  "::1/128",
  "172.16.0.0/12",
  "192.168.65.0/24",
];

export function droppedEdgeArgs(cfg: Pick<EdgeConfig, "args">): string[] {
  return parseEdgeArgs(cfg.args).dropped;
}

export function edgeTrustArgs(cfg: EdgeConfig): string[] {
  const eps = ["web", ...(edgeHttps(cfg) ? ["websecure"] : [])];
  const pp = cfg.proxyProtocolTrustedIps ?? [];
  return eps.flatMap((ep) => [
    `--entrypoints.${ep}.forwardedHeaders.trustedIPs=${EDGE_FORWARDED_TRUSTED_IPS.join(",")}`,
    ...(pp.length
      ? [`--entrypoints.${ep}.proxyProtocol.trustedIPs=${pp.join(",")}`]
      : []),
  ]);
}

export function edgeCommand(cfg: EdgeConfig): string[] {
  const https = edgeHttps(cfg);
  const proxy = dockerProxyName(cfg.org);
  const labels = cfg.dockerLabels;
  const own = parseEdgeArgs(cfg.args).keep;
  return [
    "--entrypoints.web.address=:80",
    ...(https ? ["--entrypoints.websecure.address=:443"] : []),
    ...edgeTrustArgs(cfg),
    `--providers.file.directory=${EDGE_LIVE_DIR}`,
    "--providers.file.watch=true",
    `--serversTransport.forwardingTimeouts.idleConnTimeout=${cfg.upstreamIdleSeconds ?? 1}s`,
    ...readTimeoutArgs(https ? ["web", "websecure"] : ["web"], own),
    ...(labels
      ? [
          "--providers.docker=true",
          `--providers.docker.endpoint=tcp://${proxy}:2375`,
          "--providers.docker.exposedbydefault=false",
          `--providers.docker.network=${labels.network}`,
        ]
      : []),
    "--ping=true",
    "--log.level=WARN",
    ...accessLogArgs(cfg),
    ...own,
  ];
}

export const EDGE_ACCESS_DIR = "/var/log/edge";
export const EDGE_ACCESS_RAW = `${EDGE_ACCESS_DIR}/access.json`;

export const DEFAULT_TRAEFIK_IMAGE = "traefik:v3.7.17";

export function traefikMajor(image: string): number | null {
  const ref = image.trim().split("@")[0] ?? "";
  const last = ref.slice(ref.lastIndexOf("/") + 1);
  const colon = last.indexOf(":");
  if (colon < 0) return null;
  if (last.slice(0, colon).toLowerCase() !== "traefik") return null;
  const m = /^v?(\d+)(\.\d+)*([-+].*)?$/i.exec(last.slice(colon + 1));
  return m ? Number(m[1]) : null;
}

export function edgeTracesRequests(cfg: Pick<EdgeConfig, "image">): boolean {
  return (traefikMajor(cfg.image) ?? 0) >= 3;
}

export function accessLogArgs(cfg: EdgeConfig): string[] {
  if (!cfg.accessLog?.enabled) return [];
  return [
    "--accesslog=true",
    "--accesslog.format=json",
    `--accesslog.filepath=${EDGE_ACCESS_RAW}`,
    "--accesslog.bufferingsize=0",
    ...(edgeTracesRequests(cfg)
      ? [
          "--tracing=true",
          "--tracing.otlp=true",
          "--tracing.otlp.http.endpoint=http://127.0.0.1:1/v1/traces",
        ]
      : []),
  ];
}

export function accessLogNoTraceNotice(cfg: EdgeConfig): string | null {
  if (!cfg.accessLog?.enabled || edgeTracesRequests(cfg)) return null;
  return traefikMajor(cfg.image) === null
    ? `Access log on without request ids: Den can't tell which Traefik version ${cfg.image} is.`
    : `Access log on without request ids: ${cfg.image} is older than Traefik v3.`;
}

export function accessLogNoTraceTag(cfg: EdgeConfig): string | null {
  if (!cfg.accessLog?.enabled || edgeTracesRequests(cfg)) return null;
  const version = traefikMajor(cfg.image) === null ? "unknown" : "old_major";
  return `edge: access_log_no_request_ids image=${cfg.image} version=${version}`;
}

export type EdgeImageKind = "v3" | "old_major" | "unknown";

export function edgeImageCheck(cfg: Pick<EdgeConfig, "image">): {
  status: "ok" | "warn";
  detail: string;
  image: EdgeImageKind;
  requestIdsInLog: boolean;
  defaultImage: string;
} {
  const major = traefikMajor(cfg.image);
  const fix = `Set edge.image to ${DEFAULT_TRAEFIK_IMAGE}, Den's default.`;
  const facts = {
    requestIdsInLog: edgeTracesRequests(cfg),
    defaultImage: DEFAULT_TRAEFIK_IMAGE,
  };
  if (major === null)
    return {
      ...facts,
      status: "warn",
      image: "unknown",
      detail: `edge.image ${cfg.image}: Den can't tell which Traefik version it is, so it leaves out the flags only some versions take (request ids in the access log). ${fix}`,
    };
  if (major < 3)
    return {
      ...facts,
      status: "warn",
      image: "old_major",
      detail: `edge.image ${cfg.image} is Traefik v${major}: the access log has no request ids (OTLP tracing needs v3). ${fix}`,
    };
  return {
    ...facts,
    status: "ok",
    image: "v3",
    detail: `edge.image ${cfg.image} is Traefik v${major}: every flag Den sets works`,
  };
}

export function edgeCommandDrift(
  running: readonly string[] | null,
  rendered: readonly string[],
): string[] {
  if (!running) return [];
  const a = new Set(running);
  const b = new Set(rendered);
  const changed = [
    ...rendered.filter((x) => !a.has(x)),
    ...running.filter((x) => !b.has(x)),
  ];
  if (!changed.length) return [];
  const what = new Set<string>();
  for (const c of changed)
    what.add(
      /forwardedheaders/i.test(c)
        ? "forwarded-header trust"
        : /proxyprotocol/i.test(c)
          ? "PROXY protocol"
          : /^--serverstransport\./i.test(c)
            ? "upstream idle limit"
            : /readtimeout=/i.test(c)
              ? "request read limit"
              : /^--providers\.file\.directory/i.test(c)
                ? "route folder"
                : API_FLAG.test(c)
                  ? "API off"
                  : "its command",
    );
  return [...what];
}

const portMappings = (ports: string[], addresses?: string[]): string[] =>
  addresses
    ? addresses.flatMap((a) => ports.map((p) => hostPort(a, p)))
    : ports;

export function renderEdgeCompose(
  cfg: EdgeConfig,
  ownerRoot: string = cfg.stateDir,
): string {
  const https = edgeHttps(cfg);
  const n = edgeNames(cfg.org);
  const proxy = dockerProxyName(cfg.org);
  const labels = cfg.dockerLabels;
  const external = [
    ...new Set([...(labels ? [labels.network] : []), ...cfg.networks]),
  ].filter((x) => x !== n.network && x !== proxy);
  const edgeNets = [n.network, ...(labels ? [proxy] : []), ...external];
  const services: Record<string, unknown> = {
    edge: {
      image: cfg.image,
      container_name: n.container,
      restart: "unless-stopped",
      labels: { [EDGE_ROOT_LABEL]: ownerRoot, [EDGE_ORG_LABEL]: cfg.org },
      ...(labels ? { depends_on: ["docker-proxy"] } : {}),
      command: edgeCommand(cfg),
      ...(cfg.ports
        ? {
            ports: portMappings(
              [
                `${cfg.ports.http}:80`,
                ...(https ? [`${cfg.ports.https}:443`] : []),
              ],
              cfg.publishAddresses,
            ),
          }
        : {}),
      extra_hosts: ["host.docker.internal:host-gateway"],
      volumes: [
        "./dynamic:/etc/edge/dynamic:ro",
        `live:${EDGE_LIVE_DIR}`,
        ...(cfg.tls.strategy === "mkcert"
          ? ["./certs:/etc/edge/certs:ro"]
          : []),
        ...Object.entries(cfg.mounts)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([host, target]) => `${host}:${target}:ro`),
        ...(cfg.accessLog?.enabled ? [`./access:${EDGE_ACCESS_DIR}`] : []),
      ],
      networks: edgeNets,
    },
  };
  if (labels)
    services["docker-proxy"] = {
      image: "tecnativa/docker-socket-proxy:0.3.0",
      container_name: proxy,
      restart: "unless-stopped",
      environment: {
        CONTAINERS: "1",
        NETWORKS: "1",
        EVENTS: "1",
        PING: "1",
        VERSION: "1",
        POST: "0",
      },
      volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"],
      networks: [proxy],
    };
  return yaml.stringify({
    name: n.project,
    services,
    volumes: { live: { name: n.live } },
    networks: {
      [n.network]: { external: true },
      ...(labels ? { [proxy]: { internal: true } } : {}),
      ...Object.fromEntries(external.map((x) => [x, { external: true }])),
    },
  });
}
