# Sessions

A session is one browser of its own, for one caller. The samples go below the line that opens the session in the [first sample](../README.md#1-read-a-page), with the practice shop running (`bun run shop`).

## Which sites it reaches

`open({ allow: [...] })` lists them, and everything else is refused. Without a list, nothing is reached.

- **`"*"` is every public site.** Private, loopback, link-local and cloud-metadata addresses stay blocked, unless one of this machine is listed by its address.
- **`http://` and `https://` are two addresses.** List both when a site sends http visitors to https.
- **A redirect is followed** to any address on the list, so add `https://www.shop.com` if `https://shop.com` sends visitors there. `egressPolicy: { followOffsiteRedirects: false }` (`egress` in Python, `Egress` in Go) refuses redirects to another origin, except from a site's http address to its own https one.
- **`egressPolicy: { readOnly: true }`** lets only GET, HEAD and OPTIONS out. A GET that changes something still goes.

[How this is enforced](ARCHITECTURE.md#threat-model-summary).

## How long it lasts

- **5 minutes,** unless you ask for up to 24 hours: `ttlMs`, `--ttl-ms` in the shell, `ttl_ms` in Python, `TTLMs` in Go.
- **30 minutes without use** end it sooner, so that a client that died doesn't hold a browser all day. Calls, an attached driver, someone watching and an open review link are use. Asking for its status and a running recording are not. The next call says so, with the reason `idle_expired`.
- **At the end of its block** with `await using`, or with `session.close()`. `browser.close()` ends all of them.

## When a server doesn't answer

A session on a server is yours until the server says it is gone.

- **While one is made or ended,** the client asks again under the same key, so no second browser starts. If nobody answers, `browser.close()` throws `SessionsLeftOpenError` with the ids that may still be open. Calling it again tries again.
- **When a step is sent and not answered,** or cancelled with its `signal`, the client asks whether it had begun. If not, it never will. If it had, or nobody can say, it throws `ActionUnknownAfterDispatchError`: look at the page before you repeat it.
- **When a server on this machine is gone,** its sessions ended with it. Every call says so, `close()` has nothing left to do, and a new session is the way on. Behind a router, a tunnel or a container, or with `--owner-dir`, a session can go on without what the client talks to. Then it says that nobody knows.
- **When every browser is busy,** `open()` throws `LeaseRefusedError`. `open({ waitMs: 60_000 })` waits for one instead.

## Files

[The sample](../README.md#5-upload-and-download) sends one and gets one. `waitForDownload()` returns the next download each time, and `listDownloads()` all of them. `filename` is the site's own name for it; a second `report.csv` is `report (1).csv`. As the site chooses it, `downloadFile(name, path)` never replaces a file of yours unless you add `{ replace: true }`. An `upload` step sends only files the session was given with `uploadFile()`, and its own downloads.

## Copies

`fork()` opens new browsers with this one's cookies, storage and open tabs, and with the same secrets, `onRequest` filter and allowed sites before the first page. What a page had in memory is not copied, so every page loads again.

```ts
await session.goto(`${shop}/order`);
const copies = await session.fork(2);
for (const copy of copies) await copy.act({ op: "fill", target: { name: "Name" }, value: "Ada" });
console.log(copies.length); // 2
```

`raceSession()` tries several ways at once and takes the first that works. The copies can only read, and the original is left as it was:

```ts
import { raceSession } from "@belljar/sdk";

const { value } = await raceSession(session, [
  (copy) => copy.goto(`${shop}/pay`).then(() => copy.act({ op: "click", target: { name: "Express" } })),
  (copy) => copy.goto(`${shop}/order`).then(() => copy.act({ op: "extract", selector: "h1" })),
]);
console.log(value.value); // Order
```

A copy holds the same login, so it belongs to whoever has the original. On a server it runs beside it, because secrets don't travel.

## Your own rules

`use()` puts your code before each step. It can `allow()` it, `deny()` it or `replace()` it:

```ts
session.use({
  beforeAction: ({ step, allow, deny }) => (step.op === "click" ? deny("no clicks today") : allow()),
});
await session.goto(`${shop}/order`);
await session.act({ op: "click", target: { name: "Send" } }).catch((error) => console.log(error.reason)); // hook_denied
```

`onRequest` judges the requests of the page in the same way, with Chrome on this machine.

## Other programs on the same browser

`attach()` gives the browser to another program. Until `release()`, steps of the session are refused with `controller_busy`.

```ts
const controller = await session.attach({ mode: "exclusive" });
await session.goto(shop).catch((error) => console.log(error.reason)); // controller_busy
await controller.release();
console.log((await session.goto(shop)).status); // 200
```

`release()` returns the page as the other program left it. It also works when the connection of that program broke. When its time ran out first (`ttlMs`), steps stay refused until somebody has looked: read `session.snapshot()`, then take control back with `session.handoff().resume(undefined, { reviewed: true })`.

`attach({ compatibility: "playwright" })` is for [Playwright](../README.md#9-use-your-playwright-code). A page can notice that mode, and the [self-check](BENCHMARKS.md#other-numbers-with-a-command) doesn't cover it.

## Bun and Node

The server, the command line and the whole SDK run on Bun 1.4.4 or later. The built SDK also runs on Node 24 or later, without raw CDP and Playwright on this machine's Chrome. [Tarballs for your own project](DEPLOYMENT.md#release-tarballs).
