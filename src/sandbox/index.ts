// SPDX-License-Identifier: Apache-2.0
// The sandbox for a room's programs. They may write to their folder, read this computer's tools but no user's files,
// and connect to the room's browser and nothing else. The same limits apply to every process they start.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type { Endpoint } from "../network/egress-proxy.ts";
import { linuxSandbox } from "./linux.ts";

/** On macOS: where programs and their libraries are installed. */
const TOOLS = `/System /Library /usr /bin /sbin /opt/homebrew /private/etc /private/var/select
  /private/var/db/timezone /private/var/db/dyld /dev`.split(/\s+/);

export interface SandboxOptions {
  readonly folder: string;
  /** Paths in the folder that only the room may write. */
  readonly readOnly: readonly string[];
  /** The port at which programs find the browser, and the endpoint behind it; undefined until the browser starts. */
  readonly browser?: { readonly port: number; readonly endpoint: Endpoint };
  readonly env: Readonly<Record<string, string>>;
  /** One more path that is writable, for copies. */
  readonly alsoWrites?: string;
}

/** The installation behind `python3`, with its packages. For a virtual environment, also its base installation. */
function pythons(): string[] {
  const found = Bun.which("python3");
  if (!found) return [];
  const active = resolve(dirname(found), "..");
  const settings = join(active, "pyvenv.cfg");
  const [, home = ""] =
    (existsSync(settings) && /^home\s*=\s*(.+?)\s*$/m.exec(readFileSync(settings, "utf8"))) || [];
  const isPython = (place: string) => {
    const packages = join(place, "lib");
    return existsSync(packages) && readdirSync(packages).some((name) => name.startsWith("python3"));
  };
  return (
    [...(home ? [active, dirname(home)] : []), resolve(realpathSync(found), "../..")]
      .filter(isPython)
      .flatMap((place) => [place, realpathSync(place)])
      // A python3 in ~/bin must not make the whole home folder readable.
      .filter((place) => !`${realpathSync(homedir())}/`.startsWith(`${place}/`))
  );
}
/** The Bun and Node programs wherever they are installed, but no other files next to them. With Node, also its npm. */
function runtimes(): string[] {
  const programs = ["bun", "node"].flatMap((name) => {
    const found = Bun.which(name);
    if (!found) return [];
    const program = realpathSync(found);
    return [found, program, resolve(dirname(program), "../lib/node_modules")].filter((path) =>
      existsSync(path),
    );
  });
  return [...programs, ...pythons()];
}
/** Next to Belljar or below it, depending on how it was installed. Bun may keep it in a store and only link to it. */
export const PLAYWRIGHT = realpathSync(
  dirname(Bun.resolveSync("playwright-core/package.json", import.meta.dir)),
);

const subpaths = (paths: readonly string[]) =>
  paths.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ");

function macosSandbox({ folder, readOnly, browser, alsoWrites }: SandboxOptions): string[] {
  const writes = [folder, ...(alsoWrites ? [alsoWrites] : [])];
  const profile = `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal process-info* (target same-sandbox))
(allow sysctl-read)
(allow ipc-posix-sem)
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))
(allow file-read-metadata)
(allow file-read* (literal "/") ${subpaths([...TOOLS, ...runtimes(), PLAYWRIGHT, ...writes])})
(allow file-write* ${subpaths(writes)})
(allow file-write-data (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))
(allow file-ioctl (literal "/dev/tty") (literal "/dev/null"))
${readOnly.length ? `(deny file-write* ${subpaths(readOnly)} (literal ${JSON.stringify(`${folder}/.tmp`)}))` : ""}
${browser ? `(allow network-outbound (remote ip "localhost:${browser.port}"))` : ""}
`;
  return ["/usr/bin/sandbox-exec", "-p", profile];
}

/** What is in the room's folder and on the PATH, such as an active virtual environment. Programs in the room must not
 * change it, because outside the sandbox the user's shell, and Belljar too, run what they find there. This is all of
 * the topmost folder, as a program could replace a parent of the one on the PATH. */
function placesOnPath(folder: string, path: string): string[] {
  const topmost = path.split(":").map((entry) => {
    const place = resolve(folder, entry);
    return relative(folder, existsSync(place) ? realpathSync(place) : place).split("/")[0] ?? "";
  });
  return [...new Set(topmost)]
    .filter((name) => name && name !== "..")
    .map((name) => join(folder, name))
    .filter((place) => existsSync(place));
}

/** Puts temporary files and caches into the folder that is emptied when the room ends. */
const temporary = (folder: string) => ({
  TMPDIR: `${folder}/.tmp`,
  XDG_CACHE_HOME: `${folder}/.tmp/cache`,
  BUN_INSTALL: `${folder}/.tmp/bun`,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: `${folder}/.tmp/bun/read`,
});

/** Returns a command as it runs in the sandbox, with its environment. */
export function sandboxed(
  options: SandboxOptions,
  command: readonly string[],
): { command: string[]; env: Record<string, string> } {
  const { PATH = "", LANG = "en_US.UTF-8", TERM = "dumb" } = process.env;
  const { folder, browser, alsoWrites } = options;
  const readOnly = [...options.readOnly, ...placesOnPath(folder, PATH)];
  const { port, endpoint } = browser ?? {};
  const socketFile = typeof endpoint === "string" ? endpoint : undefined;
  const sandbox =
    process.platform === "darwin"
      ? macosSandbox({ ...options, readOnly })
      : linuxSandbox({
          reads: [...runtimes(), PLAYWRIGHT, ...(socketFile ? [socketFile] : [])],
          // A mount point cannot be renamed, so programs cannot move .tmp away with the room's own files in it.
          writes: [folder, `${folder}/.tmp`, ...(alsoWrites ? [alsoWrites] : [])].filter((path) =>
            existsSync(path),
          ),
          keeps: readOnly,
          forwards: port && socketFile ? [[port, socketFile]] : [],
          at: folder,
        });
  return {
    command: [...sandbox, ...command],
    env: { PATH, LANG, TERM, HOME: folder, ...temporary(folder), ...options.env },
  };
}
