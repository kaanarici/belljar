// SPDX-License-Identifier: Apache-2.0
// One Chrome with a profile of its own. Everything it sends goes to the egress proxy; on Linux it reaches nothing else.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
const CONTROL = "control.sock";
const START_MS = 20_000;
/** They send requests that no interceptor is told of, some of them a minute later, or change addresses on the way. */
const OFF = [
  ...["Translate", "OptimizationHints", "MediaRouter", "DialMediaRouteProvider", "HttpsUpgrades"],
  ...["HttpsFirstBalancedMode", "WebPaymentsJustInTimePaymentApp", "BackgroundFetch"],
  // These send by themselves what a site asks for in a header, past the request gate.
  ...["Reporting", "NetworkErrorLogging", "DeviceBoundSessions"],
  // Chrome's own calls to its maker. The proxy stops them, unless the room may go to the same place.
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
  /** The room's own connection. When the room is gone Chrome ends with it. */
  readonly pipe: Pipe;
  /** Where the connections of programs begin, for the room only. */
  readonly address: string;
  readonly pid: number;
  readonly ended: Promise<unknown>;
  kill(): void;
}

interface ChromeOptions {
  readonly profile: string;
  /** Where the egress proxy listens; on Linux at a socket file. */
  readonly proxy: Endpoint;
  /** On Linux: the folders of its uploads and its downloads. */
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly hasExtension: boolean;
}

/** In its sandbox Chrome has every port to itself, and short paths: Linux takes no long ones for sockets. */
const BOXED = { proxyPort: 3128, controlPort: 9222, proxy: "/run/proxy.sock", profile: "/profile" };

export async function startChrome(options: ChromeOptions): Promise<Chrome> {
  const { profile, proxy, reads, writes, hasExtension } = options;
  const program = process.env.BELLJAR_CHROME_PATH ?? PLACES.find((place) => existsSync(place));
  if (!program) throw new Error("No Chrome found. Set BELLJAR_CHROME_PATH.");
  mkdirSync(join(profile, "Default"), { recursive: true, mode: 0o700 });
  writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify(PREFERENCES));
  const { PATH, HOME, USER, LANG, TZ } = process.env;
  const [, major] = /(\d+)\./.exec(execFileSync(program, ["--version"], { encoding: "utf8" })) ?? [];
  if (!major) throw new Error(`${program} is not a Chrome`);
  const system = process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "X11; Linux x86_64";
  const controlFile = join(profile, CONTROL);
  const isBoxed = typeof proxy === "string";
  const sandbox = isBoxed
    ? linuxSandbox({
        reads: [dirname(realpathSync(program)), [proxy, BOXED.proxy], ...reads],
        writes: [[profile, BOXED.profile], ...writes],
        forwards: [
          [BOXED.proxyPort, BOXED.proxy],
          [`${BOXED.profile}/${CONTROL}`, BOXED.controlPort],
        ],
        pipes: [3, 4],
        at: BOXED.profile,
      })
    : [];
  const [first = "", ...rest] = [
    ...sandbox,
    program,
    "--headless=new",
    "--remote-debugging-pipe",
    `--remote-debugging-port=${isBoxed ? BOXED.controlPort : 0}`,
    `--user-data-dir=${isBoxed ? BOXED.profile : profile}`,
    `--proxy-server=http://127.0.0.1:${isBoxed ? BOXED.proxyPort : proxy}`,
    "--proxy-bypass-list=<-loopback>",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ...["--no-first-run", "--no-default-browser-check", "--no-pings", "--disable-sync"],
    ...["--use-mock-keychain", "--password-store=basic", "--disable-breakpad"],
    ...["--disable-background-networking", "--disable-component-update", "--disable-domain-reliability"],
    // With pages kept for going back to, Playwright's page.goBack() never ends.
    "--disable-back-forward-cache",
    // They take a quarter of its memory, and nobody in a room has a use for them.
    "--disable-component-extensions-with-background-pages",
    // A page behind another would nearly stand still on a busy computer.
    ...["--disable-renderer-backgrounding", "--disable-background-timer-throttling"],
    // WebGL for computers without a graphics card.
    ...["--enable-unsafe-swiftshader", "--window-size=1280,800", "--enable-automation"],
    ...(hasExtension ? ["--enable-unsafe-extension-debugging"] : []),
    `--disable-features=${OFF.join(",")}`,
    "--enable-features=SkipListAccountsWithoutGaiaCookies",
    // Without a window Chrome calls itself something else.
    `--user-agent=Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    "about:blank",
  ];
  const log = join(profile, "chrome.log");
  const child = spawn(first, rest, {
    stdio: ["ignore", "ignore", openSync(log, "w"), "pipe", "pipe"],
    detached: true,
    env: isBoxed ? { PATH, HOME: BOXED.profile, LANG, TZ } : { PATH, HOME, USER, LANG, TZ, TMPDIR: profile },
  });
  const { pid } = child;
  const ended = new Promise((resolve) => child.once("exit", resolve).once("error", resolve));
  if (!pid) throw new Error(`Chrome did not start: ${program}`);
  // For whoever has to end it when this process cannot.
  writeFileSync(`${profile}.pid`, String(pid));
  const kill = () => {
    stop(pid);
    removeProfile(profile);
  };
  process.once("exit", kill);
  const pipe = { to: child.stdio[3] as Writable, from: child.stdio[4] as Readable };
  for (const until = Date.now() + START_MS; Date.now() < until; await Bun.sleep(10)) {
    const address = isBoxed ? await askBoxed(controlFile) : readAddress(profile);
    if (address) return { pipe, address, pid, ended, kill };
    if (child.exitCode !== null) break;
  }
  const said = readFileSync(log, "utf8").trim().split("\n").slice(-5).join("\n");
  kill();
  throw new Error(isSandboxRefused(said) ? SANDBOX_REFUSED : `Chrome did not start.\n${said}`);
}

/** Chrome writes down the port it chose. */
function readAddress(profile: string): string | undefined {
  const file = join(profile, "DevToolsActivePort");
  const [port, path] = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  return port && path ? `ws://127.0.0.1:${port}${path}` : undefined;
}
async function askBoxed(controlFile: string): Promise<string | undefined> {
  if (!existsSync(controlFile)) return undefined;
  const answer = await fetch("http://127.0.0.1/json/version", { unix: controlFile }).catch(() => undefined);
  if (!answer?.ok) return undefined;
  const { webSocketDebuggerUrl } = (await answer.json()) as { webSocketDebuggerUrl: string };
  return `ws+unix://${controlFile}:${new URL(webSocketDebuggerUrl).pathname}`;
}

/** Ends the Chrome of a room at `home` whose process is gone, if it still `isTheirs`. Returns once nothing of it runs. */
export function stopChromeOf(home: string, isTheirs: () => boolean): void {
  let pid = 0;
  try {
    pid = Number(readFileSync(join(home, "profile.pid"), "utf8"));
  } catch {
    // It had none yet, or somebody else is clearing it away.
    return;
  }
  // The number may be somebody else's by now, but not with the room's place in its command.
  const { stdout } = Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(pid)]);
  if (!stdout.toString().includes(home) || !isTheirs()) return;
  stop(pid);
  for (let i = 0; i < 100 && isAlive(-pid); i++) Bun.sleepSync(10);
}

/** Its helpers write for a moment after it is gone. */
export function removeProfile(profile: string): void {
  for (let i = 0; i < 50 && existsSync(profile); i++)
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      Bun.sleepSync(20);
    }
}
