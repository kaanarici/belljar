// SPDX-License-Identifier: Apache-2.0
// One Chrome process: its switches, its environment, its profile folder, and how it is killed.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  isProcessAlive,
  type RenderProfile,
  settlesWithin,
} from "@belljar/contracts";

import { parseDisableFeaturesSwitch } from "./chrome-args-policy.ts";
import { seedChromeNssDb, writeCaBundleFile } from "./chrome-ca.ts";
import { mourn } from "./last-rites.ts";
import { buildPersonaUserAgent, buildScreenInfoArg } from "./persona.ts";
import { inspectProcessGroup, isProcessGroupAlive, signalProcessGroup } from "./process-group.ts";
import { createSessionDir, sweepOrphanedSessionDirsOnce } from "./session-dirs.ts";

/** Whether any of a group can still write. Those that ended and wait to be noticed (zombies) cannot. */
const canWrite = (group: number) =>
  isProcessGroupAlive(group) &&
  // On macOS nobody waits to be noticed; in a container there may be nobody who would.
  (process.platform !== "linux" || inspectProcessGroup(group).some(({ state }) => state !== "Z"));

/** A killed Chrome is gone in milliseconds, but a busy host has taken over 1.5 s. */
const EXIT_LIMIT_MS = 10_000;
/** How long to try to remove a profile before saying that it is still there. */
const PROFILE_REMOVAL_LIMIT_MS = 5_000;
const PROFILE_RETRY_MS = 20;
const STDERR_TAIL = 2_048;

export interface ChromeOptions {
  readonly executablePath: string;
  /** Its major version, for its user agent. */
  readonly major: number;
  readonly profile: RenderProfile;
  readonly proxyPort: number;
  readonly graphicsMode?: ChromeGraphicsMode;
  readonly displayMode?: ChromeDisplayMode;
  /** Certificates to trust, by the hash of their key. Those of `caBundlePem` have to be among them. */
  readonly spkiPins?: readonly string[];
  /** A company's certificate authorities, trusted besides the public ones. */
  readonly caBundlePem?: string | readonly string[];
  readonly extraArgs?: readonly string[];
  /** Lets CDP load extensions. */
  readonly hasExtensions?: boolean;
  /** Decrypts with the keychain of the machine, which may ask its user. */
  readonly hasSystemKeychain?: boolean;
  /** Puts something into its new profile before it starts. */
  readonly prepare?: (userDataDir: string) => void;
}

export interface LaunchedChrome {
  readonly pid: number;
  readonly writePipe: Writable;
  readonly readPipe: Readable;
  /** The end of what it wrote to its error output. */
  stderrTail(): string;
  /** Kills it with all it started, and removes its profile. False if it is still there after a while. */
  kill(): Promise<boolean>;
}

/** Everything else stays out: proxies, keys, and whatever nobody thought of. */
const PASSED_ON = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TZ",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);
const PASSED_ON_PREFIX = /^(?:LC_|XDG_|FONTCONFIG_)/;
const SECRET_LIKE = /PROXY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH|DATABASE_URL/i;

export function buildChromeEnv(
  source: NodeJS.ProcessEnv,
  { timeZone, locale }: Pick<RenderProfile, "timeZone" | "locale"> = {},
  { caBundlePath, home, temp }: { caBundlePath?: string; home?: string; temp?: string } = {},
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const passed = Object.entries(source).filter(
    ([name]) => PASSED_ON.has(name) || (PASSED_ON_PREFIX.test(name) && !SECRET_LIKE.test(name)),
  );
  return {
    ...Object.fromEntries(passed),
    ...(timeZone && { TZ: timeZone }),
    ...(locale && platform === "linux" && { LANG: `${locale.replaceAll("-", "_")}.UTF-8` }),
    ...(caBundlePath && { SSL_CERT_FILE: caBundlePath }),
    ...(home && { HOME: home }),
    ...(temp && { TMPDIR: temp }),
  };
}

/** The longest path Linux gives a socket. */
const MAX_SOCKET_PATH = 107;
/**
 * Where Chrome puts its temporary files: with the profile, so that they go when it goes. Chrome removes them only when
 * it closes itself, and it is killed here. One is a socket, so a long path leaves them where they were.
 */
export function chromeTempDir(userDataDir: string): string | undefined {
  const socket = join(userDataDir, "com.google.Chrome.XXXXXX", "SingletonSocket");
  return socket.length <= MAX_SOCKET_PATH ? userDataDir : undefined;
}

const modeOf = ({ displayMode, profile }: ChromeOptions) =>
  displayMode === "headless" ? "headless-new" : (displayMode ?? profile.mode);

export function buildChromeArgs(
  options: ChromeOptions,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const { major, profile, proxyPort, graphicsMode, hasExtensions, spkiPins = [], extraArgs = [] } = options;
  const { viewport = { width: 1280, height: 720 }, locale = "en-US", windowPosition: at } = profile;
  const pixel = (value: number) => Math.max(0, Math.round(value));
  const disabled = new Set([
    ...["Translate", "OptimizationHints", "MediaRouter", "DialMediaRouteProvider"],
    // With these Chrome tries https first for an http page, which may not be an allowed address.
    ...["HttpsUpgrades", "HttpsFirstBalancedMode"],
    // Processes no page can tell are missing: one that draws the suggestions under the address bar, and one kept
    // ready for the next site. That makes going to another site a few milliseconds slower.
    ...["WebUIOmniboxPopup", "SpareRendererForSitePerProcess"],
    // Chrome looks for payment apps at any address a page names, and shows nobody that request.
    "WebPaymentsJustInTimePaymentApp",
  ]);
  const others = extraArgs.filter((arg) => {
    const features = parseDisableFeaturesSwitch(arg);
    for (const feature of features ?? []) disabled.add(feature);
    return !features;
  });
  return [
    ...(modeOf(options) === "headless-new" ? ["--headless=new", buildScreenInfoArg(profile)] : []),
    `--user-agent=${buildPersonaUserAgent(major, profile, platform)}`,
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(platform === "darwin" && !options.hasSystemKeychain ? ["--use-mock-keychain"] : []),
    "--disable-blink-features=AutomationControlled",
    "--disable-background-networking",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-pings",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--lang=${locale}`,
    `--window-size=${viewport.width},${viewport.height}`,
    ...(at ? [`--window-position=${pixel(at.x)},${pixel(at.y)}`] : []),
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    "--proxy-bypass-list=<-loopback>",
    ...(hasExtensions ? ["--enable-unsafe-extension-debugging"] : []),
    ...(graphicsMode === "lavapipe"
      ? ["--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist"]
      : []),
    // Hides the bar about unsupported flags, so that the window measures like anybody's (87 px of it is browser).
    // With pins the recorded reference has the bar too.
    spkiPins.length ? `--ignore-certificate-errors-spki-list=${spkiPins.join(",")}` : "--disable-infobars",
    `--disable-features=${[...disabled].join(",")}`,
    ...others,
    "about:blank",
  ];
}

/** The languages Chrome is told, without the weights it adds itself. */
export function buildAcceptLanguages({
  acceptLanguage,
  locale = "en-US",
}: RenderProfile): string | undefined {
  const wanted = acceptLanguage ?? (locale.toLowerCase() === "en-us" ? "" : locale);
  const tags = wanted.split(",").map((part) => part.replace(/;.*/, "").trim());
  return tags.filter((tag) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(tag)).join(",") || undefined;
}

export function writePreferences(userDataDir: string, profile: RenderProfile): void {
  const languages = buildAcceptLanguages(profile);
  const folder = join(userDataDir, "Default");
  const preferences = {
    webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
    intl: languages && { accept_languages: languages },
    // PDFs are downloaded then, and not shown.
    plugins: profile.enablePdfViewer === false ? { always_open_pdf_externally: true } : undefined,
    // Chrome loads pages ahead and offers sign-ins from any address a page names, and shows nobody those requests.
    // A person can turn off both.
    net: { network_prediction_options: 2 },
    profile: { default_content_setting_values: { webid_api: 2 } },
  };
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "Preferences"), JSON.stringify(preferences), { mode: 0o600 });
}

function spawnChrome(options: ChromeOptions, userDataDir: string) {
  const { executablePath, profile, caBundlePem } = options;
  writePreferences(userDataDir, profile);
  options.prepare?.(userDataDir);
  const args = buildChromeArgs(options, userDataDir);
  // Some servers send only their own certificate, which no pin covers.
  const isSeeded = caBundlePem !== undefined && seedChromeNssDb(userDataDir, caBundlePem);
  const env = buildChromeEnv(process.env, profile, {
    caBundlePath: caBundlePem && writeCaBundleFile(userDataDir, caBundlePem),
    home: isSeeded ? userDataDir : undefined,
    temp: chromeTempDir(userDataDir),
  });
  const { width = 0, height = 0 } = profile.viewport ?? {};
  const screen = `-screen 0 ${Math.max(1440, width)}x${Math.max(900, height)}x24`;
  const [command = "", ...all] = [
    ...(modeOf(options) === "xvfb" ? ["xvfb-run", "--auto-servernum", `--server-args=${screen}`] : []),
    ...[executablePath, ...args],
  ];
  // A group of its own, so that it can be killed with all it started.
  return spawn(command, all, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env, detached: true });
}

export function launchChrome(options: ChromeOptions): LaunchedChrome {
  sweepOrphanedSessionDirsOnce();
  const userDataDir = createSessionDir("profile");
  const removeProfile = () => rmSync(userDataDir, { recursive: true, force: true });
  /** Helpers of Chrome die a moment after it, and write until then. */
  const removeOnceQuiet = async () => {
    const deadline = performance.now() + PROFILE_REMOVAL_LIMIT_MS;
    let why: unknown = "a process of Chrome still writes to it";
    for (;;) {
      const isQuiet = !canWrite(pid ?? 0);
      try {
        // Hundreds of files: other sessions go on meanwhile.
        await rm(userDataDir, { recursive: true, force: true });
        if (isQuiet) return;
      } catch (error) {
        why = error;
      }
      if (performance.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, PROFILE_RETRY_MS));
    }
    process.emitWarning(
      `Belljar could not remove a closed session's Chrome profile, which may hold its cookies. Delete ${userDataDir} yourself. ${why}`,
    );
  };
  let child: ReturnType<typeof spawnChrome>;
  try {
    child = spawnChrome(options, userDataDir);
  } catch (error) {
    removeProfile();
    throw error;
  }
  const exited = new Promise<unknown>((resolve) => {
    child.once("exit", resolve).once("error", resolve);
  });
  const { pid, stderr } = child;
  const [writePipe, readPipe] = [child.stdio[3] as Writable, child.stdio[4] as Readable];
  if (!pid) {
    removeProfile();
    throw new Error(`Chrome did not start: ${options.executablePath}`);
  }
  const forget = mourn(pid);
  let tail = "";
  stderr?.on("data", (chunk) => {
    tail = `${tail}${chunk}`.slice(-STDERR_TAIL);
  });
  return {
    pid,
    writePipe,
    readPipe,
    stderrTail: () => tail.trim(),
    async kill() {
      for (const stream of [writePipe, readPipe, stderr]) stream?.destroy();
      signalProcessGroup(pid);
      if (!(await settlesWithin(exited, EXIT_LIMIT_MS)) && isProcessAlive(pid)) return false;
      forget();
      await removeOnceQuiet();
      return true;
    },
  };
}
