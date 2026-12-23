// SPDX-License-Identifier: Apache-2.0
// What a site keeps about its visitor comes along to another browser: cookies, storage and databases.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider } from "@belljar/engine";
import { EncryptedProfileStore, generateProfileMasterKey } from "../src/profiles.ts";
import { RuntimeSession } from "../src/session.ts";

const USER = { id: 1, email: "a@example.com", roles: ["admin", null, { since: 2026 }] };

/** How the app opens its database, whether it is there already or not. */
const OPEN = `new Promise((resolve, reject) => {
  const request = indexedDB.open("app", 3);
  request.onupgradeneeded = () => {
    const users = request.result.createObjectStore("users", { keyPath: "id" });
    users.createIndex("by_email", "email", { unique: true });
    request.result.createObjectStore("kv");
    request.result.createObjectStore("log", { autoIncrement: true });
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
})`;

/** Everything an app may keep. The date has no place in a file, so its entry stays behind. */
const SEED = `(async () => {
  localStorage.setItem("theme", "dark");
  sessionStorage.setItem("tab", "7");
  document.cookie = "seen=yes; path=/";
  const db = await ${OPEN};
  const change = db.transaction(["users", "kv", "log"], "readwrite");
  change.objectStore("users").put(${JSON.stringify(USER)});
  change.objectStore("kv").put({ token: "t-1" }, "auth");
  change.objectStore("kv").put(new Date(), "when");
  change.objectStore("log").add("first");
  await new Promise((resolve) => { change.oncomplete = resolve; });
  db.close();
  return true;
})()`;

/** What the app finds when it starts. */
const FIND = `(async () => {
  const db = await ${OPEN};
  const ask = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const store = (name) => db.transaction(name).objectStore(name);
  const found = {
    theme: localStorage.getItem("theme"),
    tab: sessionStorage.getItem("tab"),
    user: await ask(store("users").index("by_email").get("a@example.com")),
    isUnique: store("users").index("by_email").unique,
    auth: await ask(store("kv").get("auth")),
    kv: await ask(store("kv").getAllKeys()),
    log: await ask(store("log").getAll()),
    counts: store("log").autoIncrement,
  };
  db.close();
  return found;
})()`;
const ALL = {
  ...{ theme: "dark", tab: "7", user: USER, isUnique: true, auth: { token: "t-1" } },
  ...{ kv: ["auth"], log: ["first"], counts: true },
};

describe("a visitor's state", () => {
  let server: ReturnType<typeof Bun.serve>;
  let provider: LocalLeaseProvider;
  let origin = "";
  /** Another site to a browser. */
  let other = "";
  const cookies: (string | null)[] = [];
  const ends: (() => Promise<unknown>)[] = [];

  beforeAll(() => {
    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 6 });
    server = Bun.serve({
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/") cookies.push(request.headers.get("cookie"));
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "sid=abc; HttpOnly; Path=/; Max-Age=3600");
        // The app looks as soon as it starts, before anybody else could.
        const app = `${FIND}.then((found) => { document.title = JSON.stringify(found); })`;
        return new Response(`<!doctype html><script>${app}</script>`, { headers });
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
    other = `http://localhost:${server.port}`;
  });
  afterAll(async () => {
    for (const end of ends) await end();
    await provider.close();
    server.stop(true);
  });

  async function open(): Promise<RuntimeSession> {
    const deadlineMs = Date.now() + 60_000;
    const pending = provider.acquire({
      principalId: "visitor",
      renderProfile: { mode: "headless-new" },
      egressPolicy: { allowLoopbackOrigins: [origin, other] },
      deadlineMs,
    });
    const { control } = await pending.ready;
    const session = new RuntimeSession(control);
    ends.push(async () => {
      await session.close();
      await pending.end("completed");
    });
    return session;
  }

  test("is saved as an encrypted profile and taken up by a second browser", async () => {
    const first = await open();
    await first.goto(origin);
    await first.act({ op: "eval", fn: SEED });
    const { data, allowedOrigins } = await first.captureProfileData([origin]);
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    const profile = { principalId: "visitor", profileId: "main", allowedOrigins };
    store.save({ ...profile, data });

    const second = await open();
    const loaded = store.load(profile);
    if (!loaded) throw new Error("no profile");
    await second.restoreProfileData(loaded.data, [origin]);
    cookies.length = 0;
    await second.goto(origin);
    expect(cookies).toEqual([expect.stringContaining("sid=abc")]);
    expect(cookies[0]).toContain("seen=yes");
    expect((await second.act({ op: "eval", fn: FIND })).value).toEqual(ALL);
    const { value } = await second.act({ op: "eval", fn: "document.title" });
    expect(JSON.parse(String(value))).toEqual(ALL);

    // What the site changes later stays changed.
    await second.act({ op: "eval", fn: 'localStorage.setItem("theme", "light")' });
    await second.goto(`${origin}/later`);
    expect((await second.act({ op: "eval", fn: FIND })).value).toEqual({ ...ALL, theme: "light" });
  }, 40_000);

  test("saving at one site keeps what was saved of another", async () => {
    const theme = (at: string) => `localStorage.setItem("theme", "${at}")`;
    const first = await open();
    await first.goto(origin);
    await first.act({ op: "eval", fn: theme("first") });
    await first.captureProfileData([origin]);
    await first.goto(other);
    await first.act({ op: "eval", fn: theme("other") });
    const both = await first.captureProfileData();

    // The next one only goes to the other site.
    const second = await open();
    await second.restoreProfileData(both.data, both.allowedOrigins);
    await second.goto(other);
    await second.act({ op: "eval", fn: theme("later") });
    const { data, allowedOrigins } = await second.captureProfileData();
    expect(allowedOrigins).toEqual([origin, other]);
    const themes = data.origins.map((one) => [one.origin, one.localStorage.theme]);
    expect(themes.sort()).toEqual([
      [origin, "first"],
      [other, "later"],
    ]);
    expect(new Set(data.cookies.map(({ domain }) => domain))).toEqual(new Set(["127.0.0.1", "localhost"]));
    // Named, it is that one and no other.
    expect((await second.captureProfileData([other])).data.origins.map((one) => one.origin)).toEqual([other]);
  }, 40_000);

  test("goes from one page to another by hand, but not while a person has the browser", async () => {
    const [from, to] = [await open(), await open()];
    await from.goto(origin);
    await from.act({ op: "eval", fn: SEED });
    const state = await from.handoff().exportState();
    expect(state.cookies.map(({ name }) => name).sort()).toEqual(["seen", "sid"]);

    await to.goto(origin);
    const handoff = to.handoff();
    // Other tools write a cookie that ends with the browser this way.
    state.cookies.push({ name: "other", value: "tool", domain: "127.0.0.1", path: "/", expires: 0 });
    await handoff.pause("manual");
    await expect(handoff.importState(state)).rejects.toMatchObject({ reason: "controller_busy" });
    await expect(handoff.resume(state)).resolves.toMatchObject({ state: "resumed" });
    expect((await to.act({ op: "eval", fn: FIND })).value).toEqual(ALL);
    expect(await to.cookieHeader(origin)).toContain("other=tool");
  }, 40_000);
});
