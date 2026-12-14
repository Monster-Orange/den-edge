import * as net from "net";
import * as os from "os";

const CONNECT_MS = 1_000;

function connects(port: number, host: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (v: boolean | null) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(CONNECT_MS);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(true));
    sock.once("error", (e: NodeJS.ErrnoException) =>
      done(
        e.code === "ECONNREFUSED" ||
          e.code === "EADDRNOTAVAIL" ||
          e.code === "ENETUNREACH" ||
          e.code === "EHOSTUNREACH" ||
          e.code === "EAFNOSUPPORT"
          ? null
          : true,
      ),
    );
  });
}

function bindTaken(
  port: number,
  host: string,
  strict: boolean,
  ipv6Only = false,
): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", (e: NodeJS.ErrnoException) =>
      resolve(strict || e.code === "EADDRINUSE"),
    );
    srv.listen({ port, host, exclusive: true, ipv6Only }, () =>
      srv.close(() => resolve(false)),
    );
  });
}

export function ownAddresses(
  ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): string[] {
  const out = new Set<string>(["127.0.0.1", "::1"]);
  for (const list of Object.values(ifaces))
    for (const a of list ?? []) {
      if (a.family === "IPv6" && /^fe80:/i.test(a.address)) continue;
      out.add(a.address);
    }
  return [...out];
}

export function addressOnThisMachine(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port: 0, host: address, exclusive: true }, () =>
      srv.close(() => resolve(true)),
    );
  });
}

export async function portTakenOn(
  port: number,
  address: string,
): Promise<boolean> {
  const answered = await connects(port, address);
  return answered ?? bindTaken(port, address, false);
}

export async function portInUse(
  port: number,
  host?: string,
  addresses: () => string[] = ownAddresses,
): Promise<boolean> {
  if (host !== undefined) {
    const c = await connects(port, host);
    return c === null ? bindTaken(port, host, true) : c;
  }
  const loops = ["127.0.0.1", "::1"];
  const hits = await Promise.all(loops.map((a) => connects(port, a)));
  if (hits.some((h) => h === true)) return true;
  const others = addresses().filter((a) => !loops.includes(a));
  const taken = await Promise.all(others.map((a) => bindTaken(port, a, false)));
  if (taken.some(Boolean)) return true;
  if (await bindTaken(port, "::", false, true)) return true;
  return bindTaken(port, "0.0.0.0", false);
}

export interface PickPortOptions {
  start: number;
  reserved?: readonly number[];
  span?: number;
  inUse?: (port: number) => Promise<boolean>;
}

export async function pickFreePort(o: PickPortOptions): Promise<number | null> {
  const reserved = o.reserved ?? [];
  const inUse = o.inUse ?? ((p: number) => portInUse(p));
  const span = o.span ?? 100;
  for (let p = o.start; p <= Math.min(o.start + span, 65535); p++) {
    if (reserved.includes(p)) continue;
    if (!(await inUse(p))) return p;
  }
  return null;
}
