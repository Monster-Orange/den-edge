import * as net from "net";
import type { Exec } from "../server/exec-type.js";

export type Target = { container: string } | { port: number };

const NO_SUCH = /no such (object|container)/i;

export function projectsOf(exec: Exec): string[] | null {
  try {
    const r = exec("docker", ["ps", "--format", '{{.Label "com.docker.compose.project"}}'], { timeout: 30_000 });
    return r.code === 0 ? r.out.split("\n").map((l) => l.trim()).filter(Boolean) : null;
  } catch {
    return null;
  }
}

function containerRuns(exec: Exec, name: string): boolean {
  try {
    const r = exec("docker", ["inspect", "--type", "container", "-f", "{{.State.Running}}", name], { timeout: 30_000 });
    if (r.code !== 0) return !NO_SUCH.test(r.err);
    return r.out.trim() !== "false";
  } catch {
    return true;
  }
}

function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (answer: boolean): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(2_000, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", (e: NodeJS.ErrnoException) => done(e.code !== "ECONNREFUSED"));
  });
}

export async function stackRuns(exec: Exec, projects: string[] | null, stack: string, targets: Target[]): Promise<boolean> {
  if (!projects || projects.some((p) => p === stack || p.startsWith(`${stack}-`))) return true;
  for (const target of targets) {
    if ("container" in target ? containerRuns(exec, target.container) : await portAnswers(target.port)) return true;
  }
  return false;
}
