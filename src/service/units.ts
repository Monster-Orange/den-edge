export const LAUNCHD_LABEL = "com.den-edge.server";
export const SYSTEMD_UNIT = "den-edge.service";

export interface UnitOptions {
  node: string;
  cli: string;
  path: string;
  log: string;
  home?: string;
  label?: string;
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist({ node, cli, path, log, home, label = LAUNCHD_LABEL }: UnitOptions): string {
  const s = (v: string) => `<string>${xml(v)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${s(label)}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    ${s(node)}`,
    `    ${s(cli)}`,
    `    ${s("serve")}`,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    `  <dict><key>PATH</key>${s(path)}${home ? `<key>HOME</key>${s(home)}` : ""}</dict>`,
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    `  <key>StandardOutPath</key>${s(log)}`,
    `  <key>StandardErrorPath</key>${s(log)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

const quote = (s: string): string =>
  `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

export function systemdUnit({ node, cli, path, log }: UnitOptions): string {
  return [
    "[Unit]",
    "Description=den-edge, one local edge server",
    "",
    "[Service]",
    `ExecStart=${quote(node)} ${quote(cli)} serve`,
    `Environment=${quote(`PATH=${path}`)}`,
    "Restart=always",
    "RestartSec=2",
    `StandardOutput=append:${log}`,
    `StandardError=append:${log}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = "", ...pre] = v.split("-");
    return { core: core.split(".").map(Number), pre: pre.join("-") };
  };
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (diff) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre, undefined, { numeric: true });
}
