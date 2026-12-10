import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  BelljarError,
  type ChromeDisplayMode,
  type ChromeGraphicsMode,
  type RenderProfile,
} from "@belljar/contracts";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export interface ChromeBinaryInfo {
  executablePath: string;
  version: string;
  major: number;
  digest: string;
}

function detectChromeExecutable(explicitPath?: string): string {
  const candidates = [
    explicitPath?.trim(),
    process.env.BELLJAR_CHROME_PATH?.trim(),
    process.env.CHROME_EXECUTABLE_PATH?.trim(),
    ...CHROME_CANDIDATES,
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `No full Chrome binary found. Checked: ${candidates.join(", ")}. Set BELLJAR_CHROME_PATH to a full Chrome executable.`,
  );
}

interface CachedBinaryEntry {
  readonly key: string;
  readonly info: ChromeBinaryInfo;
}

const binaryInfoCache = new Map<string, CachedBinaryEntry>();

function buildBinaryStatKey(filePath: string, stat: BigIntStats): string {
  return `${filePath}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeNs}|${stat.ctimeNs}`;
}

export function computeFileSha256Streaming(filePath: string): {
  digestHex: string;
  beforeKey: string;
  afterFdKey: string;
  afterPathKey: string;
} {
  const hash = createHash("sha256");
  const chunkSize = 1024 * 1024;
  const buffer = Buffer.allocUnsafe(chunkSize);
  const fd = openSync(filePath, "r");
  let beforeKey = "";
  let afterFdKey = "";
  try {
    beforeKey = buildBinaryStatKey(filePath, fstatSync(fd, { bigint: true }));
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, buffer, 0, chunkSize, null);
      if (bytesRead > 0) {
        hash.update(bytesRead === chunkSize ? buffer : buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
    afterFdKey = buildBinaryStatKey(filePath, fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
  const afterPathKey = buildBinaryStatKey(filePath, statSync(filePath, { bigint: true }));
  return {
    digestHex: hash.digest("hex"),
    beforeKey,
    afterFdKey,
    afterPathKey,
  };
}

export function inspectChromeBinary(explicitPath?: string): ChromeBinaryInfo {
  const executablePath = detectChromeExecutable(explicitPath);
  const initialStat = statSync(executablePath, { bigint: true });
  const initialKey = buildBinaryStatKey(executablePath, initialStat);
  const cached = binaryInfoCache.get(executablePath);
  if (cached && cached.key === initialKey) {
    return cached.info;
  }
  binaryInfoCache.delete(executablePath);

  for (let attempt = 0; attempt < 2; attempt++) {
    const hashed = computeFileSha256Streaming(executablePath);
    if (hashed.beforeKey !== hashed.afterFdKey || hashed.beforeKey !== hashed.afterPathKey) {
      continue;
    }

    const raw = execFileSync(executablePath, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
    const postVersionKey = buildBinaryStatKey(executablePath, statSync(executablePath, { bigint: true }));
    if (postVersionKey !== hashed.beforeKey) {
      continue;
    }

    const match = raw.match(/(\d+\.\d+\.\d+\.\d+)/);
    const version = match?.[1] ?? "0.0.0.0";
    const major = Number.parseInt(version.split(".")[0] ?? "0", 10) || 0;
    const digest = `sha256:${hashed.digestHex}`;

    const info: ChromeBinaryInfo = { executablePath, version, major, digest };
    binaryInfoCache.set(executablePath, { key: hashed.beforeKey, info });
    return info;
  }

  throw new Error(`Chrome binary changed during digest inspection: ${executablePath}`);
}

export interface LaunchChromeOptions {
  executablePath?: string;
  renderProfile: RenderProfile;
  proxyPort: number;
  userAgent?: string;
  chromeMajorVersion?: number;
  graphicsMode?: ChromeGraphicsMode;
  displayMode?: ChromeDisplayMode;
  spkiPins?: string[];
  extraArgs?: string[];
}

export function buildCleanChromeUserAgent(
  majorVersion: number,
  platform: NodeJS.Platform = process.platform,
): string {
  const major = Number.isInteger(majorVersion) && majorVersion > 0 ? majorVersion : 140;
  if (platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  if (platform === "win32") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function buildChromeScreenInfoArg(
  screenWidth: number,
  screenHeight: number,
  workAreaTop = 25,
): string {
  const safeTop = Math.max(0, Math.min(workAreaTop, Math.max(0, screenHeight - 100)));
  return `--screen-info={${screenWidth}x${screenHeight} workAreaLeft=0 workAreaTop=${safeTop} workAreaRight=0 workAreaBottom=0}`;
}

export interface LaunchedChrome {
  readonly pid: number;
  readonly executablePath: string;
  readonly userDataDir: string;
  readonly writePipe: Writable;
  readonly readPipe: Readable;
  readonly process: ChildProcess;
  readonly exited: Promise<number | null>;
  killAndReap(): Promise<{ exited: boolean }>;
}

const SCRUBBED_ENV_PATTERN = /(SECRET|TOKEN|API_KEY|PASSWORD|CREDENTIAL|COOKIE|AUTH)/i;

function buildSanitizedEnv(timeZone?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SCRUBBED_ENV_PATTERN.test(key)) continue;
    env[key] = value;
  }
  if (timeZone) {
    env.TZ = timeZone;
  }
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
  "disable-extensions-except",
  "no-sandbox",
  "disable-setuid-sandbox",
  "disable-site-isolation-trials",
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

export function buildChromeArgs(options: LaunchChromeOptions, userDataDir: string): string[] {
  const width = options.renderProfile.viewport?.width ?? 1280;
  const height = options.renderProfile.viewport?.height ?? 720;
  const screenWidth = Math.max(1440, width);
  const screenHeight = Math.max(900, height);
  const locale = options.renderProfile.locale ?? "en-US";
  const effectiveMode =
    options.displayMode === "xvfb"
      ? "xvfb"
      : options.displayMode === "headless"
        ? "headless-new"
        : options.renderProfile.mode;

  const args: string[] = [];
  if (effectiveMode === "headless-new") {
    args.push("--headless=new", buildChromeScreenInfoArg(screenWidth, screenHeight));
  }
  const cleanUserAgent = options.userAgent
    ? options.userAgent.replace(/HeadlessChrome\//g, "Chrome/")
    : options.chromeMajorVersion !== undefined
      ? buildCleanChromeUserAgent(options.chromeMajorVersion)
      : undefined;
  if (cleanUserAgent) {
    args.push(`--user-agent=${cleanUserAgent}`);
  }
  args.push(
    "--remote-debugging-pipe",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-pings",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--lang=${locale}`,
    `--window-size=${width},${height}`,
    `--proxy-server=http://127.0.0.1:${options.proxyPort}`,
    "--proxy-bypass-list=<-loopback>",
  );

  if (options.graphicsMode === "lavapipe") {
    args.push("--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist");
  }

  const spkiPins = options.spkiPins?.filter(Boolean);
  if (spkiPins && spkiPins.length > 0) {
    args.push(`--ignore-certificate-errors-spki-list=${spkiPins.join(",")}`);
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

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function seedChromeWebRtcPreferences(userDataDir: string): void {
  const defaultDir = join(userDataDir, "Default");
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(defaultDir, "Preferences"),
    JSON.stringify({ webrtc: { ip_handling_policy: "disable_non_proxied_udp" } }),
    { encoding: "utf8", mode: 0o600 },
  );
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

export function launchChromeProcess(options: LaunchChromeOptions): LaunchedChrome {
  const executablePath = detectChromeExecutable(options.executablePath);
  const userDataDir = mkdtempSync(join(tmpdir(), "belljar-chrome-"));
  seedChromeWebRtcPreferences(userDataDir);
  const resolvedUserAgent =
    options.userAgent ??
    buildCleanChromeUserAgent(options.chromeMajorVersion ?? inspectChromeBinary(executablePath).major);
  const resolvedOptions: LaunchChromeOptions = {
    ...options,
    userAgent: resolvedUserAgent,
  };
  const chromeArgs = buildChromeArgs(resolvedOptions, userDataDir);
  const env = buildSanitizedEnv(options.renderProfile.timeZone);
  const effectiveMode =
    options.displayMode === "xvfb"
      ? "xvfb"
      : options.displayMode === "headless"
        ? "headless-new"
        : options.renderProfile.mode;

  let command = executablePath;
  let args = chromeArgs;

  if (effectiveMode === "xvfb") {
    const width = options.renderProfile.viewport?.width ?? 1280;
    const height = options.renderProfile.viewport?.height ?? 720;
    const screenWidth = Math.max(1440, width);
    const screenHeight = Math.max(900, height);
    command = "xvfb-run";
    args = [
      "--auto-servernum",
      `--server-args=-screen 0 ${screenWidth}x${screenHeight}x24`,
      executablePath,
      ...chromeArgs,
    ];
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

  // Drain stdout/stderr so pipes never stall Chrome.
  child.stdout?.resume();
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

    if (!hasExited) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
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
    killAndReap,
  };
}
