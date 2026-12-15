export interface EdgePorts {
  http: number;
  https: number;
}

import type { AccessLogConfig } from "./access-log.js";

export type EdgeTls =
  | { strategy: "none" }
  | { strategy: "mkcert"; ca: string | null }
  | { strategy: "files"; ca: string | null };

export interface EdgeConfig {
  org: string;
  domain: string;
  aliases: string[];
  image: string;
  workspaces: string[];
  subzones?: string[];
  routes: Record<string, string>;
  namedRoutes?: string[];
  ports: EdgePorts | null;
  publishAddresses?: string[];
  stateDir: string;
  managed?: false;
  defaultStateDir?: string;
  tls: EdgeTls;
  tlsFrom: "explicit" | "legacy" | "implicit";
  httpsRedirect: boolean;
  dockerLabels: { network: string } | null;
  include: string | null;
  mounts: Record<string, string>;
  networks: string[];
  args: string[];
  proxyProtocolTrustedIps?: string[];
  upstreamIdleSeconds?: number;
  addressRecheckSeconds?: number;
  accessLog?: AccessLogConfig;
}
