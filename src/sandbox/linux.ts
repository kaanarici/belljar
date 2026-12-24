// SPDX-License-Identifier: Apache-2.0
// The sandbox on Linux: separate namespaces, created by bubblewrap. It has only the folders it is given, and no network
// except the connections it is given. The programs of a room run in one sandbox, and its Chrome in another.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Forward } from "./port-forwarder.ts";

/** Where programs, their libraries and the configuration files that every program reads are. */
const TOOLS =
  `/usr /bin /sbin /lib /lib64 /etc/alternatives /etc/fonts /etc/group /etc/ld.so.cache /etc/ld.so.conf
  /etc/ld.so.conf.d /etc/localtime /etc/nsswitch.conf /etc/passwd /etc/ssl`.split(/\s+/);

/** A path that is the same inside the sandbox as outside, or a pair of different ones. */
type Place = string | readonly [outside: string, inside: string];

interface LinuxSandbox {
  readonly reads: readonly Place[];
  readonly writes: readonly Place[];
  /** Paths within `writes` that are read-only. */
  readonly keeps?: readonly string[];
  readonly forwards: readonly Forward[];
  /** The file descriptors to pass to the command: 3, 4 and so on. */
  readonly pipes?: readonly number[];
  readonly at: string;
}

/** Recreates a symbolic link to a tool, unless it is among the system's tools, which are mounted already. */
const link = (path: string) =>
  TOOLS.some((tools) => path.startsWith(`${tools}/`)) ? [] : ["--symlink", realpathSync(path), path];
const isLink = (place: Place) => typeof place === "string" && lstatSync(place).isSymbolicLink();

/** Ubuntu restricts which programs may create namespaces. Newer versions allow bubblewrap, but no browser inside it. */
export const isSandboxRefused = (said: string) =>
  /^bwrap: .*(?:RTM_NEWADDR|uid map|new namespace|not permitted)|SUID sandbox helper|No usable sandbox/m.test(
    said,
  );
const OWN = "belljar-box";
const OWN_PATH = `/usr/local/bin/${OWN}`;
export const SANDBOX_REFUSED = `This Linux does not let a browser run in a sandbox. On Ubuntu, allow it once, for Belljar's own copy of bubblewrap:
  sudo install /usr/bin/bwrap ${OWN_PATH}
  printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile ${OWN} ${OWN_PATH} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/${OWN}
  sudo apparmor_parser -r /etc/apparmor.d/${OWN}`;

const outside = (place: Place) => (typeof place === "string" ? place : place[0]);
const bind = (how: string, places: readonly Place[]) =>
  places.flatMap((place) => (typeof place === "string" ? [how, place, place] : [how, ...place]));

/** Returns the arguments that go before a command to run it in the sandbox. */
export function linuxSandbox({
  reads,
  writes,
  keeps = [],
  forwards,
  pipes = [],
  at,
}: LinuxSandbox): string[] {
  const program = Bun.which(OWN) ?? Bun.which("bwrap");
  if (!program) throw new Error("Rooms on Linux need bubblewrap: apt install bubblewrap");
  const all = [process.execPath, import.meta.dir, ...reads].filter((place) => existsSync(outside(place)));
  return [
    program,
    ...["--unshare-all", "--die-with-parent", "--new-session"],
    ...["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"],
    ...bind(
      "--ro-bind",
      TOOLS.filter((path) => existsSync(path)),
    ),
    ...bind(
      "--ro-bind",
      all.filter((place) => !isLink(place)),
    ),
    ...all.filter(isLink).flatMap((place) => link(outside(place))),
    ...bind("--bind", writes),
    ...bind("--ro-bind", keeps),
    ...(forwards.length
      ? [
          // Not in `at`, where Bun would read the settings of the folder.
          ...["--chdir", "/", "--"],
          process.execPath,
          resolve(import.meta.dir, "port-forwarder.ts"),
          JSON.stringify(forwards),
          JSON.stringify(pipes),
          at,
        ]
      : ["--chdir", at, "--"]),
  ];
}
