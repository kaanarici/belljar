// SPDX-License-Identifier: Apache-2.0
// Everybody who takes part, each with the settings it comes with, and the one job they all do.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserSession } from "@belljar/sdk";
import { type Browser, chromium, type Page } from "playwright-core";
import { SHOP } from "./shop.ts";

// What `bun run build` makes, because Node runs everybody here: it is what Playwright is made for.
const built = new URL("../packages/sdk/dist/index.js", import.meta.url).href;
const { createBrowser }: typeof import("@belljar/sdk") = await import(built);

const STEEL_IMAGE = "ghcr.io/steel-dev/steel-browser:latest";
const STEEL = "http://127.0.0.1:3000";
/** A full Belljar is asked again for this long: a session that has just started may turn out to need little. */
const WAIT_MS = 15_000;
const TTL_MS = 30 * 60_000;

export type Lap = (step: string) => void;

export interface Session {
  /** Opens the shop, reads the page, fills in three fields, places the order and reads what the shop says. */
  order(id: string, lap?: Lap): Promise<void>;
  /** Fails when the session is gone. */
  ping(): Promise<unknown>;
  close(): Promise<unknown>;
}

export interface Running {
  /** What exactly takes part, where that is not in this repository. */
  readonly about?: () => string;
  /** The process whose children are the browsers. */
  readonly pid: number;
  open(): Promise<Session>;
  stop(): Promise<void>;
}

export interface Contestant {
  readonly name: string;
  start(): Promise<Running>;
}

const FIELDS = { Name: "Kim Lee", City: "Oslo" };
const THANKS = "Order received";

function belljarSession(session: BrowserSession, close: () => Promise<unknown>): Session {
  return {
    async order(id, lap = () => {}) {
      await session.goto(SHOP);
      lap("goto");
      const page = await session.snapshot();
      lap("read");
      const at = (role: string, name: string) => {
        const node = page.find({ role, name, exact: true });
        if (!node) throw new Error(`no ${role} "${name}" on the page`);
        return node;
      };
      for (const [name, value] of Object.entries({ ...FIELDS, Note: id }))
        await session.act({ op: "fill", target: at("textbox", name), value });
      lap("fill 3");
      await session.act({ op: "click", target: at("button", "Place order") });
      if (!(await session.snapshot({ diff: false })).tree.includes(THANKS)) throw new Error("no thanks");
      lap("click, read");
    },
    ping: () => session.snapshot({ maxNodes: 20 }),
    close,
  };
}

/** Playwright's page as its own agent tools read it. */
export const ariaSnapshot = (page: Page) => page.ariaSnapshot({ mode: "ai" });

function playwrightSession(page: Page, close: () => Promise<unknown>): Session {
  return {
    async order(id, lap = () => {}) {
      await page.goto(SHOP);
      lap("goto");
      await ariaSnapshot(page);
      lap("read");
      for (const [name, value] of Object.entries({ ...FIELDS, Note: id }))
        await page.getByRole("textbox", { name, exact: true }).fill(value);
      lap("fill 3");
      await page.getByRole("button", { name: "Place order", exact: true }).click();
      await page.getByText(THANKS).waitFor();
      if (!(await ariaSnapshot(page)).includes(THANKS)) throw new Error("no thanks");
      lap("click, read");
    },
    ping: () => page.title(),
    close,
  };
}

async function firstPage(browser: Browser): Promise<Page> {
  const [context] = browser.contexts();
  if (!context) throw new Error("the server lent out a browser without a context");
  return context.pages()[0] ?? (await context.newPage());
}

async function answers(url: string): Promise<void> {
  const until = Date.now() + 120_000;
  for (;;) {
    const response = await fetch(url).catch((error: unknown) => error);
    if (response instanceof Response && response.ok) return;
    if (Date.now() > until) throw new Error(`${url} does not answer`, { cause: response });
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const launch = () => chromium.launch({ channel: "chrome" });

const playwrightAlone: Contestant = {
  name: "Playwright, a browser for each session",
  start: async () => ({
    pid: process.pid,
    async open() {
      const browser = await launch();
      return playwrightSession(await browser.newPage(), () => browser.close());
    },
    stop: async () => {},
  }),
};

const playwrightShared: Contestant = {
  name: "Playwright, one browser for all sessions",
  async start() {
    const browser = await launch();
    return {
      pid: process.pid,
      async open() {
        const context = await browser.newContext();
        return playwrightSession(await context.newPage(), () => context.close());
      },
      stop: () => browser.close(),
    };
  },
};

const open = { allow: [SHOP], ttlMs: TTL_MS, waitMs: WAIT_MS };

const belljarAlone: Contestant = {
  name: "Belljar, started for each session",
  start: async () => ({
    pid: process.pid,
    async open() {
      const browser = createBrowser();
      const session = await browser.open(open);
      return belljarSession(session, async () => {
        await session.close();
        await browser.close();
      });
    },
    stop: async () => {},
  }),
};

const belljarLocal: Contestant = {
  name: "Belljar, kept running",
  async start() {
    const browser = createBrowser();
    return {
      pid: process.pid,
      async open() {
        const session = await browser.open(open);
        return belljarSession(session, () => session.close());
      },
      stop: () => browser.close(),
    };
  },
};

/** `belljar daemon` with nothing but a key and a port, used through the SDK or by Playwright over CDP. */
const belljarServer = (name: string, port: number, isPlaywright = false): Contestant => ({
  name,
  async start() {
    const dir = mkdtempSync(join(tmpdir(), "belljar-bench-"));
    const [apiKey, keyFile] = [randomBytes(24).toString("base64url"), join(dir, "key")];
    writeFileSync(keyFile, apiKey, { mode: 0o600 });
    const cli = fileURLToPath(new URL("../packages/cli/src/cli.ts", import.meta.url));
    const args = [cli, "daemon", "--port", String(port), "--api-key-file", keyFile];
    const daemon = spawn("bun", args, { stdio: ["ignore", "ignore", "inherit"] });
    const ended = once(daemon, "exit");
    const endpoint = `http://127.0.0.1:${port}`;
    await answers(`${endpoint}/readyz`);
    const server = createBrowser({ endpoint, apiKey });
    return {
      pid: daemon.pid ?? 0,
      async open() {
        const session = await server.open(open);
        if (!isPlaywright) return belljarSession(session, () => session.close());
        const { wsEndpoint, headers, release } = await session.attach({ compatibility: "playwright" });
        const browser = await chromium.connectOverCDP(wsEndpoint, { headers });
        return playwrightSession(await firstPage(browser), async () => {
          await browser.close();
          await release();
          await session.close();
        });
      },
      async stop() {
        await server.close();
        daemon.kill("SIGTERM");
        await ended;
        rmSync(dir, { recursive: true });
      },
    };
  },
});

/** As its README says: one container, no options. Published on this machine only. */
const steel: Contestant = {
  name: "Steel server, driven by Playwright",
  async start() {
    const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
    const ports = ["-p", "127.0.0.1:3000:3000", "-p", "127.0.0.1:9223:9223"];
    const container = docker("run", "-d", "--rm", ...ports, STEEL_IMAGE);
    const post = async (path: string) => {
      const headers = { "content-type": "application/json" };
      const response = await fetch(`${STEEL}/v1/sessions${path}`, { method: "POST", headers, body: "{}" });
      if (!response.ok) throw new Error(`Steel said ${response.status}: ${await response.text()}`);
      return (await response.json()) as { id: string };
    };
    await answers(`${STEEL}/v1/health`);
    const image = docker("image", "inspect", "-f", "{{index .RepoDigests 0}}", STEEL_IMAGE);
    let version = "not opened";
    return {
      about: () => `${image}, Chrome ${version}`,
      pid: Number(docker("inspect", "-f", "{{.State.Pid}}", container)),
      async open() {
        const { id } = await post("");
        const browser = await chromium.connectOverCDP(`${STEEL.replace("http", "ws")}?sessionId=${id}`);
        version = browser.version();
        return playwrightSession(await firstPage(browser), async () => {
          await browser.close();
          await post(`/${id}/release`);
        });
      },
      stop: async () => void docker("rm", "-f", container),
    };
  },
};

const server = belljarServer("Belljar server", 8790);

export const CONTESTANTS = {
  /** Everybody who can do the job. */
  speed: [
    belljarAlone,
    playwrightAlone,
    belljarLocal,
    playwrightShared,
    server,
    belljarServer("Belljar server, driven by Playwright", 8791, true),
    steel,
  ],
  /** Those with many sessions at once, or as many as they can. */
  many: [belljarLocal, server, playwrightAlone, playwrightShared, steel],
};

/** One session that may go anywhere on the public internet. */
export async function readers() {
  const [belljar, playwright] = [createBrowser(), await launch()];
  return {
    openBelljar: () => belljar.open({ allow: ["*"] }),
    openPlaywright: () => playwright.newPage(),
    stop: async () => void (await Promise.all([belljar.close(), playwright.close()])),
  };
}
