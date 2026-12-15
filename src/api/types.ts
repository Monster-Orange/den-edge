export type TlsSource =
  | { strategy: "none" }
  | { strategy: "mkcert"; ca?: string }
  | { strategy: "files"; cert: string; key: string; ca?: string };

export interface Domain {
  name: string;
  aliases: string[];
  tls: TlsSource;
}

export interface DomainRequest {
  name: string;
  aliases?: string[];
  tls?: TlsSource;
}

export interface DenRequest {
  label: string;
  root: string;
  names: string[];
  domains: DomainRequest[];
  preferredPort?: number;
  listening?: boolean;
}

export interface Lease {
  port: number;
  urls: string[];
  proof: string;
  token?: string;
}

export type RouteTarget =
  | { port: number }
  | { container: string; port: number; network: string };

export interface Route {
  host: string;
  to: RouteTarget;
}

export interface OwnedRoute extends Route {
  owner: string;
  set: string | null;
}

export type RouteState = "applied" | "pending";

export interface Claim {
  host: string;
  owner: string;
}

export interface EdgeStatus {
  version: string;
  container: string;
  stateDir: string;
  https: boolean;
  publish: boolean;
  docker: boolean;
  problem?: { code: string; network?: string; host?: string };
  rejected?: { source: string; code: string; host?: string; owner?: string; reason?: string }[];
}

export const API_VERSION = 1;
