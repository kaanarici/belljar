// SPDX-License-Identifier: Apache-2.0
// Pages are watched for secrets only once there is one, and then nothing reaches a page before it is.
import { describe, expect, test } from "bun:test";
import { SecretVault } from "../src/egress.ts";
import { FakeChrome, tick } from "./fake-chrome.ts";

const SCOPE = { allowedOrigins: ["https://login.example.org"] };
const register = (vault: SecretVault, name = "PASSWORD", value = "hunter2-secret") =>
  vault.register(name, value, SCOPE);

async function lease({
  vault = new SecretVault(),
  answers = {},
  ...policy
}: {
  vault?: SecretVault;
  answers?: object;
  readOnly?: boolean;
  stripResourceTypes?: ["image"];
} = {}) {
  const chrome = new FakeChrome({ ...answers });
  chrome.page = () => 42;
  const control = await chrome.control({
    secretVault: vault,
    egressPolicy: { allowPublicInternet: true, followOffsiteRedirects: true, ...policy },
  });
  await tick();
  return {
    ...{ chrome, control, vault },
    /** Sessions told to pause every request, once for each time they were told. */
    paused: () =>
      chrome
        .of("Fetch.enable")
        .filter(({ params }) => JSON.stringify(params).includes('"http://*"'))
        .map(({ sessionId }) => sessionId),
    withoutSockets: () =>
      chrome.of("Network.emulateNetworkConditionsByRule").map(({ sessionId }) => sessionId),
    /** The browser itself holds the workers no tab holds. */
    holdsWorkers: () =>
      chrome
        .of("Target.setAutoAttach")
        .some(({ params, sessionId }) => !sessionId && JSON.stringify(params).includes("shared_worker")),
    async frame(sessionId: string, targetId: string) {
      const targetInfo = { type: "iframe", targetId, url: "" };
      chrome.say("Target.attachedToTarget", { sessionId, targetInfo }, "sess-A");
      await tick();
      await tick();
    },
  };
}

describe("a session without secrets", () => {
  test("pauses nothing, and may stop Chrome's reports", async () => {
    const { chrome, control, paused, withoutSockets, holdsWorkers } = await lease();
    expect([paused(), withoutSockets(), holdsWorkers()]).toEqual([[], [], false]);
    await control.send("Network.disable");
    expect(chrome.of("Network.disable").map(({ sessionId }) => sessionId)).toEqual(["sess-A"]);
  });

  test("still leaves out the resource types nobody wants, in frames too", async () => {
    const { chrome, withoutSockets, frame } = await lease({ stripResourceTypes: ["image"] });
    await frame("child-1", "frame-1");
    expect(chrome.of("Fetch.enable").map(({ sessionId }) => sessionId)).toEqual(["sess-A", "child-1"]);
    expect(withoutSockets()).toEqual([]);
  });
});

for (const [name, options] of [
  ["a secret from the start", () => ({ vault: withSecret() })],
  ["read-only access and no secret", () => ({ readOnly: true })],
] as const)
  test(`${name}: every request pauses, no socket opens, workers are held, and the reports stay on`, async () => {
    const { chrome, control, paused, withoutSockets, holdsWorkers } = await lease(options());
    expect(paused()).toEqual(["sess-A"]);
    expect(withoutSockets()).toEqual(["sess-A"]);
    expect(holdsWorkers()).toBe(true);
    await control.send("Network.disable");
    expect(chrome.of("Network.disable")).toEqual([]);
  });
function withSecret() {
  const vault = new SecretVault();
  register(vault);
  return vault;
}

describe("a secret that comes later", () => {
  test("no command and no code reaches a page before every page and frame is watched", async () => {
    const { chrome, control, vault, paused, withoutSockets, holdsWorkers, frame } = await lease();
    await frame("child-1", "frame-1");
    await control.send("Network.disable");
    chrome.hold("Fetch.enable");

    register(vault);
    const reloading = control.send("Page.reload");
    const evaluating = control.evaluateIsolated<number>("40 + 2");
    const inFrame = control.evaluateIsolated<number>("40 + 2", 1);
    for (let i = 0; i < 5; i++) await tick();
    expect(paused()).toEqual(["sess-A", "child-1"]);
    expect(chrome.of("Page.reload")).toEqual([]);
    expect(chrome.of("Runtime.evaluate")).toEqual([]);

    await chrome.releaseAll("Fetch.enable");
    await reloading;
    expect(await evaluating).toBe(42);
    expect(await inFrame).toBe(42);
    // Chrome reports requests again, and sockets are refused.
    expect(chrome.of("Network.enable").length).toBeGreaterThan(1);
    expect(withoutSockets()).toEqual(["sess-A", "child-1"]);
    expect(holdsWorkers()).toBe(true);
  });

  test("a page that could not be told is told again before the next command, and until then gets none", async () => {
    let isBroken = true;
    const answers = {
      "Fetch.enable": () => {
        if (isBroken) throw new Error("not now");
        return {};
      },
    };
    const { chrome, control, vault } = await lease({ answers });
    register(vault);
    await expect(control.send("Page.reload")).rejects.toThrow("not now");
    expect(chrome.of("Page.reload")).toEqual([]);
    isBroken = false;
    await control.send("Page.reload");
    expect(chrome.of("Page.reload")).toHaveLength(1);
  });

  test("another secret changes which sockets may open, and nothing else is sent twice", async () => {
    const { vault, paused, withoutSockets } = await lease();
    register(vault, "A", "value-aaaaaa");
    await tick();
    vault.register("B", "value-bbbbbb", { allowedOrigins: ["https://other.example.org"] });
    await tick();
    expect(paused()).toHaveLength(1);
    expect(withoutSockets()).toHaveLength(2);
  });

  test("a hook and a secret together pause each request once", async () => {
    const { chrome, control, vault } = await lease();
    await control.setRequestHook(async () => ({ kind: "continue" }));
    register(vault);
    await tick();
    const { patterns } = chrome.of("Fetch.enable").at(-1)?.params ?? {};
    expect(JSON.stringify(patterns).match(/"https:\/\/\*"/g)).toHaveLength(1);
  });

  test("sockets are refused again after the reports were off in between", async () => {
    const { chrome, control, vault, withoutSockets } = await lease();
    register(vault);
    await control.guarded();
    vault.delete("PASSWORD");
    await control.targets.tell(control.targets.active);
    await control.send("Network.disable");
    expect(chrome.of("Network.disable")).toHaveLength(1);
    register(vault);
    await control.guarded();
    expect(withoutSockets().length).toBeGreaterThan(1);
    const rules = chrome.of("Network.emulateNetworkConditionsByRule").at(-1)?.params.matchedNetworkConditions;
    expect(rules.length).toBeGreaterThan(0);
  });

  test("a frame that cannot be told stays paused", async () => {
    const answers = {
      "Fetch.enable": ({ sessionId }: { sessionId?: string }) => {
        if (sessionId === "child-1") throw new Error("no");
        return {};
      },
    };
    const { chrome, frame } = await lease({ vault: withSecret(), answers });
    await frame("child-1", "frame-1");
    await frame("child-2", "frame-2");
    const resumed = chrome.of("Runtime.runIfWaitingForDebugger").map(({ sessionId }) => sessionId);
    expect(resumed).toEqual(["child-2"]);
  });

  test("a closed session sends nothing more", async () => {
    const { chrome, control, vault } = await lease();
    await control.close();
    const before = chrome.asked.length;
    register(vault);
    await tick();
    expect(chrome.asked.length).toBe(before);
  });
});

test("whoever listens to a vault hears of every secret until they stop", () => {
  const vault = new SecretVault();
  const seen: number[] = [];
  const off = vault.onRegister(() => seen.push(vault.size));
  register(vault, "A", "value-aaaaaa");
  off();
  off();
  register(vault, "B", "value-bbbbbb");
  expect(seen).toEqual([1]);
});
