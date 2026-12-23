// SPDX-License-Identifier: Apache-2.0
// Every client, told what to do in one word at a time. Python and Go run as programs of their own.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { type ActionStep, type ActReceipt, messageOf } from "@belljar/contracts";
import { KEY } from "../../daemon/test/harness.ts";
import { type BrowserSession, createBrowser } from "../src/index.ts";

type Word =
  | "open"
  | `open-for ${number}`
  | "open-briefly"
  | "act"
  | "act-cancelled"
  | "click"
  | "click-briefly"
  | "open-with-profile"
  | "end"
  | "end-cancelled"
  | "close";
export interface Said {
  readonly ok?: boolean;
  readonly error?: string;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly isCancelled?: boolean;
  /** Of the saved login it was opened with: 0 when it is new, and nothing without one. */
  readonly profile?: number;
}
export interface Client {
  tell(word: Word): Promise<Said>;
  /** Takes a step, written as this client's own maps and lists. */
  step(step: ActionStep): Promise<ActReceipt>;
  stop(): Promise<void>;
}

const SDKS = resolve(import.meta.dir, "../../../sdks");
let goDriver = "";
/** For `beforeAll`: the first build on a machine takes minutes. */
export function buildGo(): void {
  if (goDriver) return;
  const dir = mkdtempSync(join(tmpdir(), "belljar-ownership-"));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  const args = ["build", "-o", join(dir, "driver"), "./testdata/ownership"];
  const built = spawnSync("go", args, { cwd: join(SDKS, "go"), encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stderr);
  goDriver = join(dir, "driver");
}

export function typescript(endpoint: string, ...allow: string[]): Client {
  const browser = createBrowser({ endpoint, apiKey: KEY });
  let session: BrowserSession | undefined;
  const press = (signal?: AbortSignal) => session?.act({ op: "press", key: "Enter" }, { signal });
  const open = async (ttlMs?: number) => {
    session = await browser.open({ allow, ttlMs });
  };
  const does: Partial<Record<Word, () => Promise<unknown> | undefined>> = {
    open,
    "open-with-profile": async () => {
      session = await browser.open({ allow, profile: "work" });
    },
    click: () => session?.act({ op: "click", target: "#go" }),
    "click-briefly": () => session?.act({ op: "click", target: "#go" }, { signal: AbortSignal.timeout(500) }),
    act: () => press(),
    "act-cancelled": () => press(AbortSignal.abort()),
    end: () => session?.close(),
    close: () => browser.close(),
  };
  return {
    tell: async (word) => {
      try {
        const [, ttlMs] = word.split("open-for ");
        await (ttlMs ? open(Number(ttlMs)) : does[word]?.());
        return { ok: true, profile: session?.profile?.version };
      } catch (error) {
        const { code, retryable = false } = error as { code?: string; retryable?: boolean };
        return {
          error: messageOf(error),
          code: code?.toLowerCase(),
          retryable,
          isCancelled: code === "aborted",
        };
      }
    },
    step: async (step) => {
      if (!session) throw new Error("no session");
      return session.act(step);
    },
    stop: async () => {},
  };
}

function driven(command: string, args: string[], env: Record<string, string> = {}): Client {
  const stdio = ["pipe", "pipe", "inherit"] as const;
  const process_ = spawn(command, args, { env: { ...process.env, ...env }, stdio: [...stdio] });
  const { stdin, stdout } = process_;
  if (!stdin || !stdout) throw new Error("no pipes");
  const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  const ask = async (line: string) => {
    stdin.write(`${line}\n`);
    return JSON.parse((await lines.next()).value ?? "{}");
  };
  return {
    tell: ask,
    step: async (step) => {
      const { receipt, error } = await ask(`step ${JSON.stringify(step)}`);
      if (error) throw new Error(error);
      return receipt;
    },
    stop: async () => {
      stdin.end();
      if (process_.exitCode === null) await once(process_, "exit");
    },
  };
}
const python = (endpoint: string, ...allow: string[]) =>
  driven("python3", ["-B", join(SDKS, "python/tests/ownership_driver.py"), endpoint, KEY, ...allow], {
    PYTHONPATH: join(SDKS, "python/src"),
  });
export const go = (endpoint: string, ...allow: string[]) => driven(goDriver, [endpoint, KEY, ...allow]);
export const CLIENTS = [
  ["TypeScript", typescript],
  ["Python", python],
  ["Go", go],
] as const;
