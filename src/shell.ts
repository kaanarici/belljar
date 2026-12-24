// SPDX-License-Identifier: Apache-2.0
// The room's shell: programs may write to their folder, read the tools of this computer but nobody's files, and reach
// the room's browser and nothing else. What they start is held to the same. macOS holds them by a sandbox profile,
// Linux by a box.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { box } from "./box.ts";

/** On macOS: where programs and their libraries are. */
const TOOLS = `/System /Library /usr /bin /sbin /opt/homebrew /private/etc /private/var/select
  /private/var/db/timezone /private/var/db/dyld /dev`.split(/\s+/);

export interface ShellOptions {
  readonly folder: string;
  /** What is in the folder that only the room writes. */
  readonly readOnly: readonly string[];
  /** Where the browser is, once there is one: at this port, on Linux through this socket file. */
  readonly browser?: { readonly port: number; readonly socketFile?: string };
  readonly env: Readonly<Record<string, string>>;
  /** One more place it may write to, for copies. */
  readonly alsoWrites?: string;
}

/** The Python that `python3` is, with its packages: one that is active, and the one it was made from. */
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
      // A python3 in ~/bin does not open your home.
      .filter((place) => !`${realpathSync(homedir())}/`.startsWith(`${place}/`))
  );
}
/** Bun and Node wherever they are installed, and nothing beside them; with Node, its npm. */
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
/** Beside Belljar or below it, by how Belljar was installed. Bun may keep it in a store and only link to it. */
export const PLAYWRIGHT = realpathSync(
  dirname(Bun.resolveSync("playwright-core/package.json", import.meta.dir)),
);

const subpaths = (paths: readonly string[]) =>
  paths.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ");

function seatbelt({ folder, readOnly, browser, alsoWrites }: ShellOptions): string[] {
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

/** What is of no use after the room goes where it is emptied. */
const temporary = (folder: string) => ({
  TMPDIR: `${folder}/.tmp`,
  XDG_CACHE_HOME: `${folder}/.tmp/cache`,
  BUN_INSTALL: `${folder}/.tmp/bun`,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: `${folder}/.tmp/bun/read`,
});

export function inRoom(
  options: ShellOptions,
  command: readonly string[],
): { command: string[]; env: Record<string, string> } {
  const { PATH = "", LANG = "en_US.UTF-8", TERM = "dumb" } = process.env;
  const { folder, readOnly, browser, alsoWrites } = options;
  const { port, socketFile } = browser ?? {};
  const walls =
    process.platform === "darwin"
      ? seatbelt(options)
      : box({
          reads: [...runtimes(), PLAYWRIGHT, ...(socketFile ? [socketFile] : [])],
          // What is mounted cannot be moved away, with the room's own files in it.
          writes: [folder, `${folder}/.tmp`, ...(alsoWrites ? [alsoWrites] : [])].filter((path) =>
            existsSync(path),
          ),
          keeps: readOnly,
          carries: port && socketFile ? [[port, socketFile]] : [],
          at: folder,
        });
  return {
    command: [...walls, ...command],
    env: { PATH, LANG, TERM, HOME: folder, ...temporary(folder), ...options.env },
  };
}
