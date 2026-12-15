import { createHash, timingSafeEqual } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { EdgeError } from "../api/errors.js";
import { secret } from "../api/state.js";
import type {
  Claim,
  Domain,
  DomainRequest,
  Lease,
  OwnedRoute,
  Route,
  TlsSource,
} from "../api/types.js";
import { pickFreePort, portInUse } from "../edge/port-pick.js";
import type { EdgePorts } from "../edge/types.js";
import { writeFileAtomic } from "../shared/atomic-write.js";
import { assertId, denRequest, routeList } from "./validate.js";

export const DEFAULT_POOL: readonly [number, number] = [7800, 7999];

export interface Auth {
  token?: string;
  admin?: boolean;
}

export interface RegistryOptions {
  stateDir: string;
  pool?: readonly [number, number];
  ports?: EdgePorts;
  domains?: Domain[];
  inUse?: (port: number) => Promise<boolean>;
}

interface DenRecord {
  label: string;
  root: string;
  port: number;
  proof: string;
  hosts: string[];
}

interface LearnedDomain extends Domain {
  owner: string;
}

interface Data {
  version: 1;
  owners: Record<string, string>;
  dens: Record<string, DenRecord>;
  sets: Record<string, Record<string, Route[]>>;
  domains: Record<string, LearnedDomain>;
}

const empty = (): Data => ({
  version: 1,
  owners: {},
  dens: {},
  sets: {},
  domains: {},
});

const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const canonical = (source: TlsSource): string =>
  JSON.stringify(source, Object.keys(source).sort());

const hash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

function load(file: string): Data {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw e;
  }
  let data: Data;
  try {
    data = JSON.parse(text) as Data;
  } catch {
    throw new Error(`${file} is not readable JSON`);
  }
  if (data?.version !== 1)
    throw new Error(`${file} has a version this server does not know`);
  return data;
}

export function openRegistry(options: RegistryOptions) {
  const file = path.join(options.stateDir, "registry.json");
  const [first, last] = options.pool ?? DEFAULT_POOL;
  const inUse = options.inUse ?? ((p: number) => portInUse(p));
  const ports = options.ports ?? { http: 80, https: 443 };
  fs.mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  let data = load(file);
  let queue: Promise<unknown> = Promise.resolve();

  const change = <T>(work: (draft: Data) => T | Promise<T>): Promise<T> => {
    const run = queue.then(async () => {
      const draft = structuredClone(data);
      const result = await work(draft);
      writeFileAtomic(file, JSON.stringify(draft, null, 2), { mode: 0o600 });
      data = draft;
      return result;
    });
    queue = run.catch(() => undefined);
    return run;
  };

  const authorize = (draft: Data, owner: string, auth: Auth): void => {
    if (auth.admin) return;
    const known = own(draft.owners, owner);
    if (
      !known ||
      !auth.token ||
      !timingSafeEqual(Buffer.from(known), Buffer.from(hash(auth.token)))
    )
      throw new EdgeError("token_mismatch", { owner });
  };

  const claimant = (
    draft: Data,
    owner: string,
    auth: Auth,
  ): string | undefined => {
    if (own(draft.owners, owner)) {
      authorize(draft, owner, auth);
      return undefined;
    }
    const token = secret();
    draft.owners[owner] = hash(token);
    return token;
  };

  const claimsOf = (draft: Data): Claim[] => [
    ...Object.entries(draft.dens).flatMap(([owner, den]) =>
      den.hosts.map((host) => ({ host, owner })),
    ),
    ...Object.entries(draft.sets).flatMap(([owner, sets]) =>
      Object.values(sets).flatMap((routes) =>
        routes.map(({ host }) => ({ host, owner })),
      ),
    ),
  ];

  const assertFree = (draft: Data, hosts: string[]): void => {
    const taken = claimsOf(draft).find((c) => hosts.includes(c.host));
    if (taken)
      throw new EdgeError("name_taken", {
        host: taken.host,
        owner: taken.owner,
      });
  };

  const freePort = async (draft: Data, not: number[] = []): Promise<number> => {
    const port = await pickFreePort({
      start: first,
      span: last - first,
      reserved: [
        ...not,
        ports.http,
        ports.https,
        ...Object.values(draft.dens).map((d) => d.port),
      ],
      inUse,
    });
    if (port === null) throw new EdgeError("port_pool_full");
    return port;
  };

  const configured = (name: string): Domain | undefined =>
    options.domains?.find((d) => d.name === name);

  const domainFor = (
    draft: Data,
    request: DomainRequest,
    owner: string,
  ): Domain => {
    const fixed = configured(request.name);
    const known = fixed ? undefined : own(draft.domains, request.name);
    const current = fixed ?? known;
    if (
      current &&
      request.tls &&
      canonical(request.tls) !== canonical(current.tls)
    )
      throw new EdgeError("domain_conflict", {
        host: request.name,
        owner: known?.owner,
      });
    if (fixed) return fixed;
    if (!known) {
      const added = {
        name: request.name,
        aliases: request.aliases ?? [],
        tls: request.tls ?? { strategy: "mkcert" as const },
        owner,
      };
      draft.domains[request.name] = added;
      return added;
    }
    known.aliases = [
      ...new Set([...known.aliases, ...(request.aliases ?? [])]),
    ];
    return known;
  };

  const domains = (): Domain[] => {
    const learned = Object.values(data.domains).filter(
      (d) => !configured(d.name),
    );
    return [
      ...(options.domains ?? []),
      ...learned.map(({ name, aliases, tls }) => ({ name, aliases, tls })),
    ];
  };

  const urlFor = (draft: Data, host: string): string => {
    const all = [...(options.domains ?? []), ...Object.values(draft.domains)];
    const domain = all
      .flatMap((d) =>
        [d.name, ...d.aliases].map((zone) => ({ zone, tls: d.tls })),
      )
      .filter((z) => host === z.zone || host.endsWith(`.${z.zone}`))
      .sort((a, b) => b.zone.length - a.zone.length)[0];
    const scheme = domain?.tls.strategy === "none" ? "http" : "https";
    const usual = scheme === "http" ? 80 : 443;
    const port = scheme === "http" ? ports.http : ports.https;
    return `${scheme}://${host}${port === usual ? "" : `:${port}`}`;
  };

  return {
    registerDen: (id: string, body: unknown, auth: Auth): Promise<Lease> =>
      change(async (draft) => {
        assertId(id, "id");
        const request = denRequest(body);
        const token = claimant(draft, id, auth);
        const before = own(draft.dens, id);
        const zones = request.domains.flatMap((d) => {
          const domain = domainFor(draft, d, id);
          return [domain.name, ...domain.aliases];
        });
        const hosts = [
          ...new Set(
            request.names.flatMap((n) => zones.map((z) => `${n}.${z}`)),
          ),
        ];
        delete draft.dens[id];
        assertFree(draft, hosts);
        let port = before?.port;
        if (port === undefined) {
          const wanted = request.preferredPort;
          const leased = Object.values(draft.dens).some(
            (d) => d.port === wanted,
          );
          port =
            wanted !== undefined &&
            wanted !== ports.http &&
            wanted !== ports.https &&
            !leased &&
            (request.listening || !(await inUse(wanted)))
              ? wanted
              : await freePort(draft);
        }
        const proof = before?.proof ?? secret();
        draft.dens[id] = {
          label: request.label,
          root: request.root,
          port,
          proof,
          hosts,
        };
        return {
          port,
          proof,
          urls: hosts.map((h) => urlFor(draft, h)),
          ...(token ? { token } : {}),
        };
      }),

    newPort: (id: string, auth: Auth): Promise<{ port: number }> =>
      change(async (draft) => {
        authorize(draft, id, auth);
        const den = own(draft.dens, id);
        if (!den) throw new EdgeError("not_found", { owner: id });
        den.port = await freePort(draft, [den.port]);
        return { port: den.port };
      }),

    releaseDen: (id: string, auth: Auth): Promise<void> =>
      change((draft) => {
        authorize(draft, id, auth);
        delete draft.dens[id];
        delete draft.sets[id];
        delete draft.owners[id];
      }),

    putRoutes: (
      owner: string,
      set: string,
      body: unknown,
      auth: Auth,
    ): Promise<{ urls: string[]; token?: string }> =>
      change((draft) => {
        assertId(owner, "owner");
        assertId(set, "set");
        const routes = routeList(body);
        const token = claimant(draft, owner, auth);
        const sets = own(draft.sets, owner) ?? {};
        delete sets[set];
        draft.sets[owner] = sets;
        assertFree(
          draft,
          routes.map((r) => r.host),
        );
        sets[set] = routes;
        return {
          urls: routes.map((r) => urlFor(draft, r.host)),
          ...(token ? { token } : {}),
        };
      }),

    deleteRoutes: (owner: string, set: string, auth: Auth): Promise<void> =>
      change((draft) => {
        authorize(draft, owner, auth);
        const sets = own(draft.sets, owner);
        if (sets) delete sets[set];
      }),

    releaseClaim: (host: string, auth: Auth): Promise<void> =>
      change((draft) => {
        const claim = claimsOf(draft).find((c) => c.host === host);
        if (!claim) throw new EdgeError("not_found", { host });
        authorize(draft, claim.owner, auth);
        const den = own(draft.dens, claim.owner);
        if (den) den.hosts = den.hosts.filter((h) => h !== host);
        const sets = own(draft.sets, claim.owner) ?? {};
        for (const [set, routes] of Object.entries(sets))
          sets[set] = routes.filter((r) => r.host !== host);
      }),

    claims: (): Claim[] => claimsOf(data),
    proofs: (): Record<string, string> =>
      Object.fromEntries(
        Object.entries(data.dens).map(([id, den]) => [id, den.proof]),
      ),
    domains,
    routes: (): OwnedRoute[] => [
      ...Object.entries(data.dens).flatMap(([owner, den]) =>
        den.hosts.map((host) => ({
          host,
          owner,
          set: null,
          to: { port: den.port },
        })),
      ),
      ...Object.entries(data.sets).flatMap(([owner, sets]) =>
        Object.entries(sets).flatMap(([set, routes]) =>
          routes.map((r) => ({ ...r, owner, set })),
        ),
      ),
    ],
  };
}

export type Registry = ReturnType<typeof openRegistry>;
