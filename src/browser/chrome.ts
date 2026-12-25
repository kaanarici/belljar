// SPDX-License-Identifier: Apache-2.0
// One Chrome with its own profile. Everything it sends goes to the egress proxy; on Linux it can reach nothing else.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Endpoint } from "../network/egress-proxy.ts";
import { isSandboxRefused, linuxSandbox, SANDBOX_REFUSED } from "../sandbox/linux.ts";
import { isAlive, stop } from "../sandbox/programs.ts";
import type { Pipe } from "./devtools.ts";

const PLACES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];
/** Where the Chrome of the room at `home` has its profile. */
export const profileIn = (home: string) => join(home, "profile");
const CONTROL = "control.sock";
const SOCKET_LINK = "SingletonSocket";
const ADDRESS_FILE = "DevToolsActivePort";
const START_MS = 20_000;
/** Features of Chrome that a room does without. */
const DISABLED_FEATURES = [
  // The list below the address bar: a page in a process of its own, which nobody sees without a window.
  "WebUIOmniboxPopup",
  // These send requests that are never offered for interception, some of them a minute later, or rewrite addresses.
  ...["Translate", "OptimizationHints", "MediaRouter", "DialMediaRouteProvider", "HttpsUpgrades"],
  ...["HttpsFirstBalancedMode", "WebPaymentsJustInTimePaymentApp", "BackgroundFetch"],
  // These send requests on their own when a site asks for them in a header, bypassing the request gate.
  ...["Reporting", "NetworkErrorLogging", "DeviceBoundSessions"],
  // Chrome's own requests to Google. The proxy stops them, unless the room allows the same site.
  ...["NetworkTimeServiceQuerying", "AimEnabled", "PreconnectToSearch", "AutofillServerCommunication"],
];
const PREFERENCES = {
  webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
  net: { network_prediction_options: 2 },
  profile: { default_content_setting_values: { webid_api: 2 } },
  signin: { allowed: false },
  safebrowsing: { enabled: false },
  alternate_error_pages: { enabled: false },
};

export interface Chrome {
  /** The room's own connection. When the room's process is gone, Chrome ends too. */
  readonly pipe: Pipe;
  /** Where the connections for programs lead. Only the room may use it directly. */
  readonly address: string;
  readonly pid: number;
  readonly ended: Promise<unknown>;
  kill(): void;
}

/** An installed Chrome, whose version is known. */
export interface InstalledChrome {
  readonly program: string;
  /** "159" for Chrome 159. */
  readonly major: string;
}

interface ChromeOptions {
  /** Undefined to look for it now. */
  readonly installed?: InstalledChrome;
  readonly profile: string;
  /** Where the egress proxy listens; on Linux, a socket file. */
  readonly proxy: Endpoint;
  /** On Linux: the folders it may read for uploads, and write for downloads. */
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly hasExtension: boolean;
}

/** In its sandbox Chrome has all ports to itself. The paths are short because Linux limits those of socket files. */
const IN_SANDBOX = { proxyPort: 3128, controlPort: 9222, proxy: "/run/proxy.sock", profile: "/profile" };

/** Chrome cannot start for a moment while it replaces itself with an update, so try again after these pauses. */
const RETRY_PAUSES_MS = [1_000, 3_000];

function programPath(): string {
  const program = process.env.BELLJAR_CHROME_PATH ?? PLACES.find((place) => existsSync(place));
  if (!program) throw new Error("No Chrome found. Set BELLJAR_CHROME_PATH.");
  return program;
}
/** Finds Chrome and asks it for its version. */
export async function findChrome(): Promise<InstalledChrome> {
  const program = programPath();
  let said = "";
  try {
    // Without the other variables, which may be secrets.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const asked = Bun.spawn([program, "--version"], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(asked.stdout).text();
    // Other programs print a version too, and one that is damaged may still print it.
    if ((await asked.exited) === 0) said = text;
  } catch {
    throw new Error(`${program} cannot be run`);
  }
  const [, major] = /(\d+)\./.exec(said) ?? [];
  if (!major) throw new Error(`${program} is not a Chrome`);
  return { program, major };
}

function argumentsOf({ profile, proxy, hasExtension }: ChromeOptions, major: string): string[] {
  const isSandboxed = typeof proxy === "string";
  const system = process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64";
  return [
    "--headless=new",
    "--remote-debugging-pipe",
    `--remote-debugging-port=${isSandboxed ? IN_SANDBOX.controlPort : 0}`,
    `--user-data-dir=${isSandboxed ? IN_SANDBOX.profile : profile}`,
    `--proxy-server=http://127.0.0.1:${isSandboxed ? IN_SANDBOX.proxyPort : proxy}`,
    "--proxy-bypass-list=<-loopback>",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ...["--no-first-run", "--no-default-browser-check", "--no-pings", "--disable-sync"],
    ...["--use-mock-keychain", "--password-store=basic", "--disable-breakpad"],
    ...["--disable-background-networking", "--disable-component-update", "--disable-domain-reliability"],
    // With the back/forward cache, Playwright's page.goBack() never returns.
    "--disable-back-forward-cache",
    // These take a quarter of Chrome's memory and are of no use in a room.
    "--disable-component-extensions-with-background-pages",
    // Otherwise a page in the background nearly stops on a busy computer.
    ...["--disable-renderer-backgrounding", "--disable-background-timer-throttling"],
    // Otherwise only one window opens for each click, and the 201st change of an address in ten seconds is dropped.
    ...["--disable-popup-blocking", "--disable-ipc-flooding-protection"],
    // Without a window, too, Chrome plays sound on the computer's speakers.
    "--mute-audio",
    // A server has no mouse. Sites that are told so show no menus that open under one. These numbers mean "has a mouse".
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
    // On Linux they make the page narrower.
    "--hide-scrollbars",
    // Provides WebGL on computers without a graphics card.
    ...["--enable-unsafe-swiftshader", "--window-size=1280,800", "--enable-automation"],
    ...(hasExtension ? ["--enable-unsafe-extension-debugging"] : []),
    `--disable-features=${DISABLED_FEATURES.join(",")}`,
    "--enable-features=SkipListAccountsWithoutGaiaCookies",
    // Without a window, Chrome would identify itself as HeadlessChrome.
    `--user-agent=Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    // Its own first page would exist before the room could monitor it.
    "--no-startup-window",
  ];
}

/** Returns what to put before Chrome's command to run it in a sandbox; nothing on macOS, which has none for it. */
function sandboxFor(program: string, { profile, proxy, reads, writes }: ChromeOptions): string[] {
  if (typeof proxy !== "string") return [];
  return linuxSandbox({
    reads: [dirname(realpathSync(program)), [proxy, IN_SANDBOX.proxy], ...reads],
    writes: [[profile, IN_SANDBOX.profile], ...writes],
    forwards: [
      [IN_SANDBOX.proxyPort, IN_SANDBOX.proxy],
      [`${IN_SANDBOX.profile}/${CONTROL}`, IN_SANDBOX.controlPort],
    ],
    pipes: [3, 4],
    at: IN_SANDBOX.profile,
  });
}

/** Starts Chrome once. If it exits or hangs before it can be used, returns the end of its log. */
async function launch(options: ChromeOptions): Promise<Chrome | string> {
  const { profile, proxy } = options;
  const { program, major } = options.installed ?? (await findChrome());
  const isSandboxed = typeof proxy === "string";
  const args = argumentsOf(options, major);
  const [first = "", ...rest] = [...sandboxFor(program, options), program, ...args];
  const { PATH, HOME, USER, LANG, TZ } = process.env;
  const log = join(profile, "chrome.log");
  // What an earlier attempt left: an address that no longer exists, and a socket file that this one has to create.
  for (const name of [ADDRESS_FILE, CONTROL]) rmSync(join(profile, name), { force: true });
  removeSocketOf(profile);
  const child = spawn(first, rest, {
    stdio: ["ignore", "ignore", openSync(log, "w"), "pipe", "pipe"],
    detached: true,
    env: isSandboxed
      ? { PATH, HOME: IN_SANDBOX.profile, LANG, TZ }
      : { PATH, HOME, USER, LANG, TZ, TMPDIR: profile },
  });
  const { pid } = child;
  const ended = new Promise((done) => child.once("exit", done).once("error", done));
  if (!pid) return `${program} cannot be run`;
  // Lets another process end Chrome if this one cannot.
  writeFileSync(`${profile}.pid`, String(pid));
  const kill = () => {
    stop(pid);
    removeProfile(profile);
  };
  process.once("exit", kill);
  const pipe = { to: child.stdio[3] as Writable, from: child.stdio[4] as Readable };
  for (const until = Date.now() + START_MS; Date.now() < until; await Bun.sleep(10)) {
    const address = isSandboxed ? await askSandboxed(join(profile, CONTROL)) : readAddress(profile);
    if (address) {
      copySocketLink(profile);
      return { pipe, address, pid, ended, kill };
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
  }
  process.off("exit", kill);
  stop(pid);
  return readFileSync(log, "utf8").trim().split("\n").slice(-5).join("\n") || "It said nothing.";
}

export async function startChrome(options: ChromeOptions): Promise<Chrome> {
  const { profile } = options;
  // Trying again does not help if there is none.
  programPath();
  mkdirSync(join(profile, "Default"), { recursive: true, mode: 0o700 });
  writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify(PREFERENCES));
  let why = "";
  for (const pause of [0, ...RETRY_PAUSES_MS]) {
    await Bun.sleep(pause);
    // An update may have replaced the Chrome that was found before.
    const attempt = pause ? { ...options, installed: undefined } : options;
    const result = await launch(attempt).catch((error: Error) => error.message);
    if (typeof result !== "string") return result;
    why = result;
    if (isSandboxRefused(why)) break;
  }
  removeProfile(profile);
  throw new Error(isSandboxRefused(why) ? SANDBOX_REFUSED : `Chrome did not start.\n${why}`);
}

/** Chrome writes the port that it chose into a file. */
function readAddress(profile: string): string | undefined {
  const file = join(profile, ADDRESS_FILE);
  const [port, path] = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  return port && path ? `ws://127.0.0.1:${port}${path}` : undefined;
}
async function askSandboxed(controlFile: string): Promise<string | undefined> {
  if (!existsSync(controlFile)) return undefined;
  const answer = await fetch("http://127.0.0.1/json/version", { unix: controlFile }).catch(() => undefined);
  if (!answer?.ok) return undefined;
  const { webSocketDebuggerUrl } = (await answer.json()) as { webSocketDebuggerUrl: string };
  return `ws+unix://${controlFile}:${new URL(webSocketDebuggerUrl).pathname}`;
}

/** Ends the Chrome of the room at `home`, whose process is gone, if `isTheirs` still holds. Waits up to a second. */
export function stopChromeOf(home: string, isTheirs: () => boolean): void {
  let pid = 0;
  try {
    pid = Number(readFileSync(`${profileIn(home)}.pid`, "utf8"));
  } catch {
    // Chrome had not started yet, or another process is already removing the room.
    return;
  }
  // The process ID may have been reused, but not by a command that contains the path of this room.
  const { stdout } = Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(pid)]);
  if (!stdout.toString().includes(home) || !isTheirs()) return;
  stop(pid);
  for (let i = 0; i < 100 && isAlive(-pid); i++) Bun.sleepSync(10);
}

/** On macOS, Chrome keeps the socket that locks a profile in a folder of its own among the temporary files of the user,
 * and leaves it there when it is killed. When Chrome ends by itself it removes its link to the folder first, and may be
 * killed right then. So the room keeps a copy of the link. */
const copiedLink = (profile: string) => `${profile}.socket`;
/** Returns where Chrome's socket is; empty if Chrome has not come that far, or on Linux, where its sandbox has it. */
function socketOf(link: string): string {
  if (process.platform !== "darwin") return "";
  try {
    const socket = readlinkSync(link);
    return /^(?:com\.google\.Chrome|org\.chromium\.Chromium)\./.test(basename(dirname(socket))) ? socket : "";
  } catch {
    return "";
  }
}
function copySocketLink(profile: string): void {
  const socket = socketOf(join(profile, SOCKET_LINK));
  if (socket) symlinkSync(socket, copiedLink(profile));
}
function removeSocketOf(profile: string): void {
  for (const link of [join(profile, SOCKET_LINK), copiedLink(profile)]) {
    const socket = socketOf(link);
    if (socket) rmSync(dirname(socket), { recursive: true, force: true });
  }
}

/** Retries, because Chrome's helper processes still write for a moment after it has ended. */
export function removeProfile(profile: string): void {
  removeSocketOf(profile);
  for (let i = 0; i < 50 && existsSync(profile); i++)
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      Bun.sleepSync(20);
    }
}
