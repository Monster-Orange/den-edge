import * as fs from "fs";
import * as path from "path";
import { EdgeError } from "../api/errors.js";
import { createApiServer, listenApi } from "../api/server.js";
import { adminToken } from "../api/state.js";
import type { Domain } from "../api/types.js";
import { sh } from "../edge/exec.js";
import type { EdgeConfig } from "../edge/types.js";
import { openRegistry, type Registry } from "../registry/registry.js";
import { ensureCertificate, type Certificate } from "./certs.js";
import { renderDynamic } from "./dynamic.js";
import type { Exec } from "./exec-type.js";
import { acquireLock } from "./lock.js";
import { FolderBusy, withFolderLock } from "./folder-lock.js";
import { MARKER_FILE } from "../adopt/adopt.js";
import { applyProxy } from "./proxy.js";
import { edgeNames } from "../edge/render.js";
import { orgOfContainer, readSettings, SettingsError, type Settings } from "./settings.js";
import { readIncludes, syncRoutesDir, type IncludedFile, type Rejected } from "./sources.js";

export interface ServerOptions {
  stateDir: string;
  settingsFile: string;
  routesDir?: string;
  version: string;
  name?: string;
  exec?: Exec;
  inUse?: (port: number) => Promise<boolean>;
  reconcileMs?: number;
  onShutdown?: () => void;
}

const zonesOf = (d: Domain): string[] => [d.name, ...d.aliases];

const within = (host: string, zone: string): boolean => host === zone || host.endsWith(`.${zone}`);

function domainFor(domains: Domain[], host: string): Domain | undefined {
  return domains
    .flatMap((domain) => zonesOf(domain).map((zone) => ({ zone, domain })))
    .filter(({ zone }) => within(host, zone))
    .sort((a, b) => b.zone.length - a.zone.length)[0]?.domain;
}

function orgOf(options: { name?: string }, settings: Settings): string {
  if (settings.container) return orgOfContainer(settings.container);
  return options.name ?? "den";
}

function applyAll(
  settings: Settings,
  registry: Registry,
  options: ServerOptions & { exec: Exec },
  recreate: boolean,
  extra: IncludedFile[],
  keep: string[],
): void {
  const routes = registry.routes();
  const known = registry.domains();
  const unlisted = routes.filter((r) => !domainFor(known, r.host));
  const domains: Domain[] = [
    ...known,
    ...unlisted.map((r) => ({ name: r.host, aliases: [], tls: { strategy: "mkcert" as const } })),
  ];
  const certificates: Certificate[] = [];
  const failed: EdgeError[] = [];
  const broken = new Set<Domain>();
  for (const domain of domains) {
    const hosts = routes.filter((r) => domainFor(domains, r.host) === domain).map((r) => r.host);
    try {
      const certificate = ensureCertificate(domain, hosts, options.stateDir, options.exec);
      if (certificate) certificates.push(certificate);
    } catch (e) {
      if (!(e instanceof EdgeError)) throw e;
      failed.push(e);
      broken.add(domain);
    }
  }
  const https = domains.length === 0 || domains.some((d) => d.tls.strategy !== "none");
  const config: EdgeConfig = {
    org: orgOf(options, settings),
    domain: "localhost",
    aliases: [],
    image: settings.image,
    workspaces: [],
    routes: {},
    ports: settings.publish ? settings.ports : null,
    publishAddresses: settings.publishAddresses,
    stateDir: options.stateDir,
    tls: https ? { strategy: "mkcert", ca: null } : { strategy: "none" },
    tlsFrom: "explicit",
    httpsRedirect: true,
    dockerLabels: settings.dockerLabels,
    include: null,
    mounts: settings.mounts,
    networks: settings.networks,
    args: settings.args,
    proxyProtocolTrustedIps: settings.proxyProtocolTrustedIps,
    upstreamIdleSeconds: settings.upstreamIdleSeconds,
  };
  applyProxy({
    config,
    stateDir: options.stateDir,
    routes: renderDynamic({
      routes: routes.filter((r) => !broken.has(domainFor(domains, r.host)!)),
      domainOf: (host) => domainFor(domains, host),
      proofs: registry.proofs(),
      certificates,
      httpsPort: settings.ports.https,
      upstreamIdleSeconds: settings.upstreamIdleSeconds,
    }),
    networks: [...new Set(routes.flatMap((r) => ("network" in r.to ? [r.to.network] : [])))],
    extra,
    keep,
    recreate,
    exec: options.exec,
  });
  if (failed.length) throw failed[0];
}

export async function startServer(options: ServerOptions) {
  const release = acquireLock(options.stateDir, options.version);
  try {
    const settings = readSettings(options.settingsFile);
    if (settings.container && options.name !== undefined && edgeNames(options.name).container !== settings.container)
      throw new SettingsError("container", options.settingsFile);
    const exec = options.exec ?? sh;
    const registry = openRegistry({
      stateDir: options.stateDir,
      pool: settings.portPool,
      ports: settings.ports,
      domains: settings.domains,
      inUse: options.inUse,
    });
    const routesDir = options.routesDir ?? path.join(path.dirname(options.settingsFile), "routes.d");
    let rejected: Rejected[] = [];
    let docker = true;
    let problem: { code: string; network?: string; host?: string } | undefined;
    let recreate = true;
    let queue: Promise<unknown> = Promise.resolve();
    const apply = (): Promise<void> => {
      const run = queue.then(async () => {
        try {
          const fromFiles = await syncRoutesDir(registry, routesDir);
          const included = readIncludes(settings.include, registry);
          rejected = [...fromFiles, ...included.rejected];
          const copy = (run: typeof exec): void => applyAll(settings, registry, { ...options, exec: run }, recreate, included.files, included.keep);
          if (!fs.existsSync(path.join(options.stateDir, MARKER_FILE))) copy(exec);
          else
            await withFolderLock(options.stateDir, (touch) =>
              copy((cmd, args, opts) => {
                touch();
                return exec(cmd, args, opts);
              }),
            ).catch((e: unknown) => {
              throw e instanceof FolderBusy ? new EdgeError("internal", { reason: "edge_busy" }) : e;
            });
          docker = true;
          problem = undefined;
          recreate = false;
        } catch (e) {
          docker = !(e instanceof EdgeError && e.code === "docker_down");
          problem = e instanceof EdgeError
              ? { code: e.code, ...(e.host ? { [e.code === "network_missing" ? "network" : "host"]: e.host } : {}) }
              : undefined;
          if (e instanceof EdgeError && e.code === "cert_failed") recreate = false;
          throw e;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    };
    const api = createApiServer({
      registry,
      adminToken: adminToken(options.stateDir),
      apply,
      shutdown: options.onShutdown,
      status: () => ({
        version: options.version,
        container: edgeNames(orgOf(options, settings)).container,
        stateDir: options.stateDir,
        https: registry.domains().length === 0 || registry.domains().some((d) => d.tls.strategy !== "none"),
        publish: settings.publish,
        docker,
        ...(problem ? { problem } : {}),
        rejected,
      }),
    });
    await listenApi(api, path.join(options.stateDir, "api.sock"));
    await api.refresh();
    const timer = options.reconcileMs ? setInterval(() => void api.refresh(), options.reconcileMs) : null;
    return {
      refresh: api.refresh,
      close: async (): Promise<void> => {
        if (timer) clearInterval(timer);
        api.closeAllConnections();
        await new Promise((resolve) => api.close(resolve));
        await queue;
        release();
      },
    };
  } catch (e) {
    release();
    throw e;
  }
}
