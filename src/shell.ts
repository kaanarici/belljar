// SPDX-License-Identifier: Apache-2.0
// The room's shell: programs may write to their folder, read the tools of this computer but nobody's files, and reach
// the room's browser and nothing else. What they start is held to the same. macOS holds them by a sandbox profile,
// Linux by a box.
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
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

/** Bun and Node wherever they are installed, and nothing beside them; with Node, its npm. */
function runtimes(): string[] {
  return ["bun", "node"].flatMap((name) => {
    const found = Bun.which(name);
    if (!found) return [];
    const program = realpathSync(found);
    return [found, program, resolve(dirname(program), "../lib/node_modules")].filter((path) =>
      existsSync(path),
    );
  });
}
/** The packages that come with the room, such as Playwright. */
const PACKAGES = realpathSync(resolve(import.meta.dir, "../node_modules"));
/** Bun may keep them in a store and only link to them. */
const PLACES = [PACKAGES, realpathSync(resolve(PACKAGES, "playwright-core"))];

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
(allow file-read* (literal "/") ${subpaths([...TOOLS, ...runtimes(), ...PLACES, ...writes])})
(allow file-write* ${subpaths(writes)})
(allow file-write-data (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))
(allow file-ioctl (literal "/dev/tty") (literal "/dev/null"))
${readOnly.length ? `(deny file-write* ${subpaths(readOnly)})` : ""}
${browser ? `(allow network-outbound (remote ip "localhost:${browser.port}"))` : ""}
`;
  return ["/usr/bin/sandbox-exec", "-p", profile];
}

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
          reads: [...runtimes(), ...PLACES, ...(socketFile ? [socketFile] : [])],
          writes: [folder, ...(alsoWrites ? [alsoWrites] : [])],
          keeps: readOnly,
          carries: port && socketFile ? [[port, socketFile]] : [],
          at: folder,
        });
  return {
    command: [...walls, ...command],
    env: { PATH, LANG, TERM, HOME: folder, TMPDIR: `${folder}/.tmp`, NODE_PATH: PACKAGES, ...options.env },
  };
}
