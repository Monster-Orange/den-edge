import type { EdgeConfig } from "../../../src/edge/types.js";

export const edgeConfig = (over: Partial<EdgeConfig> = {}): EdgeConfig => ({
  org: "acme",
  domain: "acme.localhost",
  aliases: [],
  image: "traefik:v3.7.17",
  workspaces: [],
  routes: {},
  ports: { http: 80, https: 443 },
  stateDir: "/tmp/acme/edge",
  tls: { strategy: "mkcert", ca: null },
  tlsFrom: "explicit",
  httpsRedirect: true,
  dockerLabels: null,
  include: null,
  mounts: {},
  networks: [],
  args: [],
  ...over,
});
