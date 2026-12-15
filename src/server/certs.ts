import { createHash, X509Certificate } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { EdgeError } from "../api/errors.js";
import type { Domain } from "../api/types.js";
import { writeFileAtomic } from "../shared/atomic-write.js";
import type { Exec } from "./exec-type.js";

const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

export interface Certificate {
  name: string;
  digest: string;
}

export const caRoot = (stateDir: string, ca?: string): string => ca ?? path.join(stateDir, "ca");

export function certNamesFor(domain: Domain, hosts: string[]): string[] {
  const zones = [domain.name, ...domain.aliases];
  const covered = (host: string): boolean =>
    zones.some((z) => host === z || (host.endsWith(`.${z}`) && !host.slice(0, -z.length - 1).includes(".")));
  const inside = (host: string): boolean => zones.some((z) => host.endsWith(`.${z}`));
  const deeper = hosts.filter((h) => inside(h) && !covered(h));
  return [...zones.flatMap((z) => [z, `*.${z}`]), ...[...new Set(deeper)].sort()];
}

function expiring(certFile: string): boolean {
  try {
    const cert = new X509Certificate(fs.readFileSync(certFile));
    return Date.parse(cert.validTo) - Date.now() < RENEW_BEFORE_MS;
  } catch {
    return false;
  }
}

function writeIfChanged(file: string, data: Buffer, mode: number): void {
  try {
    if (fs.readFileSync(file).equals(data)) return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  writeFileAtomic(file, data, { mode });
}

export function ensureCertificate(
  domain: Domain,
  hosts: string[],
  stateDir: string,
  exec: Exec,
): Certificate | null {
  if (domain.tls.strategy === "none") return null;
  const dir = path.join(stateDir, "certs");
  const certFile = path.join(dir, `${domain.name}.pem`);
  const keyFile = path.join(dir, `${domain.name}-key.pem`);
  const failed = new EdgeError("cert_failed", { host: domain.name });
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (domain.tls.strategy === "files") {
      writeIfChanged(certFile, fs.readFileSync(domain.tls.cert), 0o644);
      writeIfChanged(keyFile, fs.readFileSync(domain.tls.key), 0o600);
    } else {
      const names = certNamesFor(domain, hosts);
      const root = caRoot(stateDir, domain.tls.ca);
      const stamp = path.join(dir, `${domain.name}.names`);
      const want = [root, ...names].join("\n");
      const current =
        fs.existsSync(certFile) &&
        fs.existsSync(stamp) &&
        fs.readFileSync(stamp, "utf-8") === want &&
        !expiring(certFile);
      if (!current) {
        if (domain.tls.ca) {
          for (const f of ["rootCA.pem", "rootCA-key.pem"])
            if (!fs.existsSync(path.join(root, f))) throw failed;
        } else fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const made = exec("mkcert", ["-cert-file", certFile, "-key-file", keyFile, ...names], {
          env: { CAROOT: root },
        });
        if (made.code !== 0) throw failed;
        fs.chmodSync(keyFile, 0o600);
        writeFileAtomic(stamp, want);
      }
    }
    const digest = createHash("sha256").update(fs.readFileSync(certFile)).digest("hex");
    return { name: domain.name, digest };
  } catch (e) {
    console.error(e);
    throw failed;
  }
}
