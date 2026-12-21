// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  BelljarError,
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  type RenderProfile,
} from "@belljar/contracts";
import * as ChromeBinary from "./chrome-binary.ts";
import { mergeSpkiPins, seedChromeNssDb, writeCaBundleFile } from "./chrome-ca.ts";
import { isProcessAlive, isProcessGroupAlive } from "./process-group.ts";

export { mergeSpkiPins, seedChromeNssDb, writeCaBundleFile } from "./chrome-ca.ts";

export {
  inspectProcessGroup,
  isProcessAlive,
  isProcessGroupAlive,
  type ProcessGroupMember,
  signalProcessGroup,
} from "./process-group.ts";

export interface LaunchChromeOptions {
  executablePath?: string;
  renderProfile: RenderProfile;
  proxyPort: number;
  userAgent?: string;
  chromeMajorVersion?: number;
  graphicsMode?: ChromeGraphicsMode;
  displayMode?: ChromeDisplayMode;
  spkiPins?: string[];
  /** Corporate CA bundle: its SPKI pins join `spkiPins` and its roots are exposed via `SSL_CERT_FILE`. */
  caBundlePem?: string | readonly string[];
  extraArgs?: string[];
  /** Adds `--enable-unsafe-extension-debugging` so CDP `Extensions.loadUnpacked` can load confined MV3 extensions. */
  enableExtensions?: boolean;
}

export interface LaunchedChrome {
  readonly pid: number;
  readonly executablePath: string;
  readonly userDataDir: string;
  readonly writePipe: Writable;
  readonly readPipe: Readable;
  readonly process: ChildProcess;
  readonly exited: Promise<number | null>;
  stderrTail(): string;
  killAndReap(): Promise<{ exited: boolean }>;
}

const ALLOWED_CHROME_ENV_KEYS: ReadonlySet<string> = new Set([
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

const ALLOWED_CHROME_ENV_PREFIXES: readonly string[] = ["LC_", "XDG_", "FONTCONFIG_"];
const DENIED_PREFIX_SUFFIX_PATTERN = /(PROXY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH|DATABASE_URL)/i;

function isAllowedChromeEnvKey(key: string): boolean {
  if (ALLOWED_CHROME_ENV_KEYS.has(key)) return true;
  if (!ALLOWED_CHROME_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  return !DENIED_PREFIX_SUFFIX_PATTERN.test(key);
}

/** Builds a minimal allowlisted environment for Chrome; unknown vars and all proxy/secret vars are dropped. */
export function buildChromeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  timeZone?: string,
  locale?: string,
  platform: NodeJS.Platform = process.platform,
  caBundlePath?: string,
  homeOverride?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (!isAllowedChromeEnvKey(key)) continue;
    env[key] = value;
  }
  if (timeZone) {
    env.TZ = timeZone;
  }
  if (locale && platform === "linux") {
    env.LANG = `${locale.replace(/-/g, "_")}.UTF-8`;
  }
  if (caBundlePath) env.SSL_CERT_FILE = caBundlePath;
  if (homeOverride) env.HOME = homeOverride;
  return env;
}

const SAFE_DISABLED_CHROME_FEATURES = [
  "Translate",
  "OptimizationHints",
  "MediaRouter",
  "DialMediaRouteProvider",
] as const;

/**
 * Switches Belljar owns: routing through the egress broker, the CDP pipe, the profile directory, WebRTC's
 * proxied-UDP policy, and the sandbox. An extra arg that repeats one would silently win (Chrome keeps the
 * last value) and bypass the broker. Extensions are refused too: an extension's proxy setting outranks the
 * command line, and helper-process launchers would run outside the sandbox.
 */
const RESERVED_CHROME_SWITCHES: ReadonlySet<string> = new Set([
  "proxy-server",
  "proxy-bypass-list",
  "no-proxy-server",
  "proxy-pac-url",
  "proxy-auto-detect",
  "host-resolver-rules",
  "host-rules",
  "disable-web-security",
  "remote-debugging-port",
  "remote-debugging-pipe",
  "remote-debugging-address",
  "remote-allow-origins",
  "user-data-dir",
  "ignore-certificate-errors",
  "ignore-certificate-errors-spki-list",
  "webrtc-ip-handling-policy",
  "force-webrtc-ip-handling-policy",
  "load-extension",
  "enable-unsafe-extension-debugging",
  "disable-extensions-except",
  "no-sandbox",
  "disable-setuid-sandbox",
  "disable-seccomp-filter-sandbox",
  "disable-namespace-sandbox",
  "disable-gpu-sandbox",
  "single-process",
  "no-zygote",
  "disable-site-isolation-trials",
  "ssl-key-log-file",
  "log-net-log",
  "disk-cache-dir",
  "renderer-cmd-prefix",
  "utility-cmd-prefix",
  "browser-subprocess-path",
  "gpu-launcher",
  "remote-debugging-io-pipes",
]);

export class ChromeArgRejectedError extends BelljarError {
  readonly code = "CHROME_ARG_REJECTED" as const;
  readonly arg: string;

  constructor(arg: string, detail: string) {
    super(`Chrome extra arg rejected (${detail}): ${arg}`);
    this.name = "ChromeArgRejectedError";
    this.arg = arg;
  }
}

/** Throws `ChromeArgRejectedError` for any extra arg that would override a reserved switch. */
export function assertSafeChromeExtraArgs(extraArgs: readonly string[]): void {
  for (const arg of extraArgs) {
    if (typeof arg !== "string") throw new ChromeArgRejectedError(String(arg), "not a string");
    // Chromium reads `--name` and `-name` case-insensitively; anything else is a URL or file it would open.
    const match = /^--?([^=]*)/.exec(arg);
    if (!match) throw new ChromeArgRejectedError(arg, "only switches are allowed");
    const name = (match[1] ?? "").toLowerCase();
    if (name === "") throw new ChromeArgRejectedError(arg, "switch terminator is not allowed");
    if (RESERVED_CHROME_SWITCHES.has(name)) throw new ChromeArgRejectedError(arg, "reserved switch");
  }
}

const displayModeOf = (options: LaunchChromeOptions) =>
  options.displayMode === "xvfb"
    ? "xvfb"
    : options.displayMode === "headless"
      ? "headless-new"
      : options.renderProfile.mode;

export function buildChromeArgs(
  options: LaunchChromeOptions,
  userDataDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const { viewport, locale = "en-US" } = options.renderProfile;

  const args: string[] = [];
  if (displayModeOf(options) === "headless-new") {
    args.push("--headless=new", ChromeBinary.buildScreenInfoArg(options.renderProfile));
  }
  const cleanUserAgent = options.userAgent
    ? options.userAgent.replace(/HeadlessChrome\//g, "Chrome/")
    : options.chromeMajorVersion !== undefined
      ? ChromeBinary.buildPersonaUserAgent(options.chromeMajorVersion, options.renderProfile)
      : undefined;
  if (cleanUserAgent) {
    args.push(`--user-agent=${cleanUserAgent}`);
  }
  args.push(
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(platform === "darwin" ? ["--use-mock-keychain"] : []),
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
    `--window-size=${viewport?.width ?? 1280},${viewport?.height ?? 720}`,
    ...(options.renderProfile.windowPosition
      ? [
          `--window-position=${Math.max(0, Math.round(options.renderProfile.windowPosition.x))},${Math.max(0, Math.round(options.renderProfile.windowPosition.y))}`,
        ]
      : []),
    `--proxy-server=http://127.0.0.1:${options.proxyPort}`,
    "--proxy-bypass-list=<-loopback>",
  );
  if (options.enableExtensions === true) args.push("--enable-unsafe-extension-debugging");

  if (options.graphicsMode === "lavapipe") {
    args.push("--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist");
  }

  const spkiPins = mergeSpkiPins(options.spkiPins, options.caBundlePem);
  if (spkiPins.length > 0) {
    args.push(`--ignore-certificate-errors-spki-list=${spkiPins.join(",")}`);
  } else {
    // Suppresses Chrome's 56px unsupported-flag infobar so outerHeight - innerHeight matches stock Chrome (87px).
    // Kept off when SPKI pins are active so SPKI-pinned oracle captures match the golden reference identically.
    args.push("--disable-infobars");
  }

  const disabledFeatures = new Set<string>(SAFE_DISABLED_CHROME_FEATURES);
  const passthroughExtraArgs: string[] = [];
  if (options.extraArgs?.length) {
    assertSafeChromeExtraArgs(options.extraArgs);
    for (const extraArg of options.extraArgs) {
      if (extraArg.startsWith("--disable-features=")) {
        const rawList = extraArg.slice("--disable-features=".length);
        for (const feat of rawList.split(",")) {
          const trimmed = feat.trim();
          if (trimmed) disabledFeatures.add(trimmed);
        }
      } else {
        passthroughExtraArgs.push(extraArg);
      }
    }
  }
  if (disabledFeatures.size > 0) {
    args.push(`--disable-features=${[...disabledFeatures].join(",")}`);
  }
  if (passthroughExtraArgs.length > 0) {
    args.push(...passthroughExtraArgs);
  }
  args.push("about:blank");
  return args;
}

function toChromeAcceptLanguagesPref(acceptLanguage: string): string {
  return acceptLanguage
    .split(",")
    .map((part) => part.split(";")[0]?.trim() ?? "")
    .filter((tag) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(tag))
    .join(",");
}

/** Chrome `--accept-lang`/`intl.accept_languages` value for a profile; the single owner of that cleanup. */
export function buildAcceptLanguages(profile: RenderProfile): string | undefined {
  const raw =
    profile.acceptLanguage ??
    (profile.locale && profile.locale.toLowerCase() !== "en-us" ? profile.locale : undefined);
  if (!raw) return undefined;
  const cleaned = toChromeAcceptLanguagesPref(raw);
  return cleaned || undefined;
}

/** `disablePdfViewer` makes Chrome download `application/pdf` navigations instead of opening its viewer. */
export function seedChromeWebRtcPreferences(
  userDataDir: string,
  acceptLanguage?: string,
  { disablePdfViewer = false }: { disablePdfViewer?: boolean } = {},
): void {
  const defaultDir = join(userDataDir, "Default");
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  const prefLangs = acceptLanguage ? toChromeAcceptLanguagesPref(acceptLanguage) : "";
  const prefs: Record<string, unknown> = {
    webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
    ...(prefLangs ? { intl: { accept_languages: prefLangs } } : {}),
    ...(disablePdfViewer ? { plugins: { always_open_pdf_externally: true } } : {}),
  };
  writeFileSync(join(defaultDir, "Preferences"), JSON.stringify(prefs), {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function createRetryableProcessReaper(
  attemptReap: () => Promise<{ exited: boolean }>,
): () => Promise<{ exited: boolean }> {
  let reaping: Promise<{ exited: boolean }> | undefined;
  return (): Promise<{ exited: boolean }> => {
    if (reaping) return reaping;
    const task = (async (): Promise<{ exited: boolean }> => attemptReap())();
    const stored: Promise<{ exited: boolean }> = task.then(
      (res) => {
        if (!res.exited && reaping === stored) {
          reaping = undefined;
        }
        return res;
      },
      (err) => {
        if (reaping === stored) {
          reaping = undefined;
        }
        throw err;
      },
    );
    reaping = stored;
    return stored;
  };
}

function prepareChromeLaunch(
  executablePath: string,
  options: LaunchChromeOptions,
  userDataDir: string,
): { chromeArgs: string[]; env: NodeJS.ProcessEnv } {
  seedChromeWebRtcPreferences(userDataDir, buildAcceptLanguages(options.renderProfile), {
    disablePdfViewer: options.renderProfile.enablePdfViewer === false,
  });
  const resolvedUserAgent =
    options.userAgent ??
    ChromeBinary.buildPersonaUserAgent(
      options.chromeMajorVersion ?? ChromeBinary.inspectChromeBinary(executablePath).major,
      options.renderProfile,
    );
  const nssSeeded = options.caBundlePem ? seedChromeNssDb(userDataDir, options.caBundlePem) : false;
  const resolvedOptions: LaunchChromeOptions = {
    ...options,
    userAgent: resolvedUserAgent,
    ...(nssSeeded ? { caBundlePem: undefined } : {}),
  };
  const chromeArgs = buildChromeArgs(resolvedOptions, userDataDir);
  const caBundlePath = options.caBundlePem ? writeCaBundleFile(userDataDir, options.caBundlePem) : undefined;
  const { timeZone, locale } = options.renderProfile;
  const env = buildChromeEnv(
    process.env,
    timeZone,
    locale,
    process.platform,
    caBundlePath,
    nssSeeded ? userDataDir : undefined,
  );
  return { chromeArgs, env };
}

export function launchChromeProcess(options: LaunchChromeOptions): LaunchedChrome {
  const executablePath = ChromeBinary.detectChromeExecutable(options.executablePath);
  const userDataDir = mkdtempSync(join(tmpdir(), "belljar-chrome-"));
  let chromeArgs: string[];
  let env: NodeJS.ProcessEnv;
  try {
    ({ chromeArgs, env } = prepareChromeLaunch(executablePath, options, userDataDir));
  } catch (error) {
    rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
  let command = executablePath;
  let args = chromeArgs;
  if (displayModeOf(options) === "xvfb") {
    const { width = 1280, height = 720 } = options.renderProfile.viewport ?? {};
    command = "xvfb-run";
    const screen = `-screen 0 ${Math.max(1440, width)}x${Math.max(900, height)}x24`;
    args = ["--auto-servernum", `--server-args=${screen}`, executablePath, ...chromeArgs];
  }

  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    env,
    detached: true,
  });

  const writePipe = child.stdio[3] as Writable | null;
  const readPipe = child.stdio[4] as Readable | null;
  if (!writePipe || !readPipe || child.pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error("Failed to establish Chrome CDP stdio pipes (fd 3/4)");
  }

  // Drain stdout/stderr continuously so pipes never stall Chrome, retaining a bounded stderr tail for diagnostics.
  const STDERR_TAIL_LIMIT = 2_048;
  let stderrTailText = "";
  child.stdout?.resume();
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderrTailText = `${stderrTailText}${text}`.slice(-STDERR_TAIL_LIMIT);
  });
  child.stderr?.resume();

  const pid = child.pid;
  let hasExited = false;
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      hasExited = true;
      resolve(code);
    });
    child.once("error", () => {
      hasExited = true;
      resolve(null);
    });
  });

  const killAndReap = createRetryableProcessReaper(async (): Promise<{ exited: boolean }> => {
    try {
      writePipe.destroy();
      readPipe.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {
      // ignore
    }

    if (!hasExited || isProcessGroupAlive(pid)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      if (!hasExited) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_500);
            timer.unref?.();
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    const confirmed = hasExited || !isProcessAlive(pid);
    if (!confirmed) {
      return { exited: false };
    }

    try {
      child.unref();
    } catch {
      // ignore
    }

    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return { exited: true };
  });

  return {
    pid,
    executablePath,
    userDataDir,
    writePipe,
    readPipe,
    process: child,
    exited,
    stderrTail: () => stderrTailText.trim(),
    killAndReap,
  };
}
