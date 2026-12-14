import * as net from "net";

export const PUBLISH_ADDRESSES_KEY = "publish_addresses";

function canonical(entry: unknown): string | null {
  if (typeof entry !== "string") return null;
  if (net.isIPv4(entry)) return entry;
  const inner = /^\[([^\]%]+)\]$/.exec(entry)?.[1];
  if (!inner || !net.isIPv6(inner)) return null;
  return new URL(`http://[${inner}]`).hostname.slice(1, -1);
}

export function parsePublishAddresses(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length === 0)
    throw new Error(
      `${PUBLISH_ADDRESSES_KEY} must be a list of IP addresses (leave it out to publish on every address)`,
    );
  const out = v.map((entry) => {
    const address = canonical(entry);
    if (address === null)
      throw new Error(
        `${PUBLISH_ADDRESSES_KEY}: ${JSON.stringify(entry)} is not an IP address (IPv6 goes in brackets: "[::1]")`,
      );
    return address;
  });
  return [...new Set(out)];
}

export const hostPort = (address: string, port: number | string): string =>
  `${address.includes(":") ? `[${address}]` : address}:${port}`;

export const portText = (
  addresses: readonly string[] | undefined,
  port: number,
): string => addresses?.map((a) => hostPort(a, port)).join(" ") ?? `:${port}`;

export function boundPort(
  binds: readonly { HostIp?: unknown; HostPort?: unknown }[],
): string | null {
  const bound = binds.filter(
    (b) => typeof b.HostPort === "string" && b.HostPort,
  );
  if (!bound.length) return null;
  if (bound.every((b) => !b.HostIp)) return String(bound[0]!.HostPort);
  return bound
    .map((b) => hostPort(String(b.HostIp ?? ""), String(b.HostPort)))
    .sort()
    .join(", ");
}
