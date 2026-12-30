#!/usr/bin/env node
import * as fs from "fs";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { adopt, adoptedOrg, importEdge, undoAdopt } from "./adopt/adopt.js";
import { adminToken, baseStateDir, defaultStateDir, edgeSocket } from "./api/state.js";
import { USAGE, quick } from "./cli-args.js";
import { connectEdge } from "./client/client.js";
import { sh } from "./edge/exec.js";
import { caRoot } from "./server/certs.js";
import { startServer } from "./server/serve.js";
import { defaultSettingsFile, readSettings } from "./server/settings.js";
import { down, up, type ServiceDeps } from "./service/manage.js";


const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const version = (JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf-8")) as { version: string })
  .version;

const client = () => connectEdge({ socket: edgeSocket() });
const admin = () => adminToken(defaultStateDir());

const service = (): ServiceDeps => ({
  platform: process.platform,
  home: os.homedir(),
  label: readSettings(defaultSettingsFile()).serviceLabel,
  uid: process.getuid?.() ?? 0,
  node: process.execPath,
  path: process.env.PATH ?? "",
  packageDir,
  yamlDir: path.dirname(createRequire(import.meta.url).resolve("yaml/package.json")),
  version,
  exec: sh,
  running: () =>
    client()
      .status()
      .then(
        (s) => s.version,
        () => null,
      ),
  shutdown: async () => {
    await client().request("POST", "/v1/shutdown", {}, admin());
  },
});

async function serve(): Promise<void> {
  let stop = (): void => {};
  const server = await startServer({
    stateDir: defaultStateDir(),
    settingsFile: defaultSettingsFile(),
    version,
    name: adoptedOrg(baseStateDir()),
    reconcileMs: 30_000,
    onShutdown: () => stop(),
  });
  stop = () => void server.close().then(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

async function run([command, argument]: string[]): Promise<number> {
  if (command === "serve") await serve();
  else if (command === "up") {
    const r = await up(service());
    console.log(`${r.outcome} ${r.version}`);
  } else if (command === "down") await down(service());
  else if (command === "status") console.log(JSON.stringify(await client().status(), null, 2));
  else if (command === "claims") for (const c of await client().claims()) console.log(`${c.host}\t${c.owner}`);
  else if (command === "release" && argument) {
    const claimed = (await client().claims()).some((c) => c.host === argument);
    if (claimed) await client().releaseClaim(argument, admin());
    else await client().release(argument, admin());
  } else if (command === "adopt" || command === "import") {
    const where = { stateDir: baseStateDir(), settingsFile: defaultSettingsFile() };
    if (command === "adopt" && argument === "--undo") await undoAdopt(where);
    else if (!argument) {
      console.error(USAGE);
      return 2;
    } else {
      const input = { ...where, folder: path.resolve(argument), exec: sh };
      const r = await (command === "adopt" ? adopt(input) : importEdge(input));
      console.log(`${command} ${r.container}: ${r.claims} claims`);
      for (const d of r.dropped) console.log(`dropped ${d.stack}: its owner ${d.owner} is gone (${d.root})`);
    }
  } else if (command === "trust") {
    const root = caRoot(defaultStateDir());
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    return sh("mkcert", ["-install"], { env: { CAROOT: root }, inherit: true }).code;
  } else {
    console.error(USAGE);
    return 2;
  }
  return 0;
}

const fast = quick(process.argv.slice(2), version);
if (fast) {
  console.log(fast.out);
  process.exit(fast.code);
}

run(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
