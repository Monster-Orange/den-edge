const OWNER_LABELS =
  /^ {4}labels:\n {6}den\.edge\.root: [^\n]*\n {6}den\.edge\.org: [^\n]*\n/m;
const EDGE_TRUST =
  /^ {6}- --entrypoints\.[a-z]+\.forwardedHeaders\.trustedIPs=[^\n]*\n/gm;
const EDGE_IDLE =
  /^ {6}- --serversTransport\.forwardingTimeouts\.idleConnTimeout=\d+s\n/m;

const EDGE_READ =
  /^ {6}- --entrypoints\.[a-z]+\.transport\.respondingTimeouts\.readTimeout=600s\n/gm;

export function withoutOwnerLabels(compose: string): string {
  if (!OWNER_LABELS.test(compose))
    throw new Error("the edge's owner labels are missing");
  if (!compose.match(EDGE_TRUST))
    throw new Error("the edge's forwarded-header trust is missing");
  if (!EDGE_IDLE.test(compose))
    throw new Error("the edge's upstream idle limit is missing");
  if (!compose.match(EDGE_READ))
    throw new Error("the edge's request read limit is missing");
  return compose
    .replace(EDGE_READ, "")
    .replace(OWNER_LABELS, "")
    .replace(EDGE_TRUST, "")
    .replace(EDGE_IDLE, "");
}

const SERVICE_TRANSPORT = /^ {8}serversTransport: den-upstream\n/gm;
const TRANSPORTS =
  /^ {2}serversTransports:\n {4}den-upstream:\n {6}forwardingTimeouts:\n {8}idleConnTimeout: \d+s\n/m;

export function withoutUpstreamTransport(dynamic: string): string {
  const uses = dynamic.match(SERVICE_TRANSPORT)?.length ?? 0;
  const services =
    dynamic.match(/^ {4}route-[^\n]*:\n {6}loadBalancer:\n/gm)?.length ?? 0;
  if (uses !== services)
    throw new Error(
      `${services} routes but ${uses} name the den-upstream transport`,
    );
  if (services && !TRANSPORTS.test(dynamic))
    throw new Error("the den-upstream transport is missing");
  return dynamic.replace(SERVICE_TRANSPORT, "").replace(TRANSPORTS, "");
}

const DASHBOARD_ROUTER =
  /^ {4}dashboard:\n {6}entryPoints:\n {8}- [a-z]+\n {6}rule: [^\n]*\n {6}service: api@internal\n( {6}tls: \{\}\n)?/m;
const DASHBOARD_FLAG = /^ {6}- --api\.dashboard=true\n/m;

export function withoutDashboard<T extends object>(golden: T): T {
  const out: Record<string, unknown> = {
    ...(golden as Record<string, unknown>),
  };
  for (const [k, v] of Object.entries(out))
    if (typeof v === "string")
      out[k] = v.replace(DASHBOARD_ROUTER, "").replace(DASHBOARD_FLAG, "");
  return out as T;
}
