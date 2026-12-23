# Belljar

[![CI](https://github.com/kaanarici/belljar/actions/workflows/ci.yml/badge.svg)](https://github.com/kaanarici/belljar/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-3b82f6)](LICENSE)

Belljar gives your scripts and AI agents a real Chrome, on your laptop or on your own servers.
It reaches only the sites you list, fills in passwords your agent never sees, and says whether each step worked.
You drive it from TypeScript, [Python](sdks/python/README.md), [Go](sdks/go/README.md), the [shell](docs/AGENT-TOOLS.md#in-the-shell) or [MCP](docs/AGENT-TOOLS.md#over-mcp).

**Take it** if an agent or a script works on sites with logins, and a wrong click or a leaked password would hurt.
**Take [Playwright](https://playwright.dev)** to test your own site, or for Firefox and Safari. **Take a hosted service** if you don't want to run browsers, or need CAPTCHAs solved: Belljar solves none.

> Version 0.1, before the first release. It isn't on npm yet, and the API can still change.

## Start

You need [Bun](https://bun.sh) 1.4.4 or later and [Google Chrome](https://www.google.com/chrome/), on Linux (x86_64) or macOS. CI tests Linux; use macOS for development.

```bash
git clone https://github.com/kaanarici/belljar.git && cd belljar
bun install
bun run belljar open https://news.ycombinator.com
```

That opens the page in Chrome and prints it as text. `@e3` is the name of a link, to click it by:

```text
page "Hacker News" (https://news.ycombinator.com/)
...
  link @e3 "new" /newest
  link @e4 "past" /front
...
```

If it doesn't, `bun run doctor` says what is missing and how to fix it.

**In your own project**, add the SDK from the clone. This builds the package and publishes nothing; run it again after an update:

```bash
bun run add-to ../my-project
```

**For a coding agent**, run `claude mcp add belljar -- bun "$PWD/packages/cli/src/cli.ts" mcp` in the clone. [Other agents, and passwords for them](docs/AGENT-TOOLS.md#over-mcp).

## Ten jobs

The samples run as they are, on a practice shop that comes with the clone: start it with `bun run shop` in another terminal. [CI runs each of them](tests/readme-examples.test.ts) on the same shop and compares what it prints.

### 1. Read a page

Save this as `first.ts`, in the clone or in your project, and run `bun first.ts`:

```ts
import { createBrowser } from "@belljar/sdk";

const shop = "http://127.0.0.1:4000";
await using browser = createBrowser();
await using session = await browser.open({ allow: [shop] });

await session.goto(shop);
console.log((await session.snapshot()).tree);
```

```text
page "Practice shop" (http://127.0.0.1:4000/)
...
  text "[Desk lamp @e5 /item/lamp] $49"
...
```

`allow` lists the sites the session may reach. Everything else is refused, and private addresses need to be listed by name. **Jobs 2 to 9 go below the `open` line**, in place of the last two.

### 2. Fill in a form

```ts
await session.goto(`${shop}/order`);
await session.act({ op: "fill", target: { name: "Name" }, value: "Ada" });
await session.act({ op: "click", target: { role: "button", name: "Send" } });
console.log((await session.act({ op: "extract", selector: "h1" })).value); // Thank you, Ada
```

A target is a control by its name, as a person would say it. A ref such as `@e3` or a CSS selector works too. [All steps](docs/STEPS.md): drag, select, keys, points on the screen and more.

### 3. Sign in without showing the password

```ts
await session.registerSecret("pw", process.env.PW, { allowedOrigins: [shop] });
await session.goto(`${shop}/login`);
await session.act({ op: "fill", target: { name: "User" }, value: "ada" });
await session.act({ op: "fill", target: { name: "Password" }, secret: "pw" });
await session.act({ op: "click", target: { role: "button", name: "Sign in" } });
console.log((await session.act({ op: "extract", selector: "h1" })).value); // Hello, ada
```

Run it with `PW="correct horse 9" bun first.ts`. The value is filled only on `allowedOrigins`, and hidden in the page text and pictures an agent gets. A request that carries it elsewhere is stopped if it is in [a form Belljar recognises](SECURITY.md#which-copies-of-a-secret-are-blocked).

### 4. Stay signed in

```ts
await using mine = await browser.open({ allow: [shop], profile: "acct" });
await mine.goto(`${shop}/account`);
if (mine.profile?.isNew) {
  await mine.registerSecret("pw", process.env.PW, { allowedOrigins: [shop] });
  await mine.act({ op: "fill", target: { name: "User" }, value: "ada" });
  await mine.act({ op: "fill", target: { name: "Password" }, secret: "pw" });
  await mine.act({ op: "click", target: { role: "button", name: "Sign in" } });
  await mine.saveProfile();
}
console.log((await mine.act({ op: "extract", selector: "h1" })).value); // Hello, ada
```

The second run is signed in from the start. The login is encrypted, with its key beside it: that protects a copied file, [not a stolen laptop](SECURITY.md#the-key-of-saved-logins).

### 5. Upload and download

```ts
await Bun.write("resume.txt", "my resume");
await session.goto(`${shop}/files`);
const resume = await session.uploadFile("resume.txt");
await session.act({ op: "upload", target: { name: "Resume" }, files: [resume.path] });
await session.act({ op: "click", target: { name: "Get CSV" } });
const file = await session.waitForDownload();
const { bytes } = await session.downloadFile(file.filename, "./report.csv", { replace: true });
console.log(file.filename, bytes); // report.csv 17
```

A step can send only files your program gave to `uploadFile`, so a model that writes the steps can't send another one.

### 6. and 7. Get data, or a whole task done, with your own model

Any OpenAI-compatible server will do. This one is [Ollama](https://ollama.com) on your machine, after `ollama pull qwen2.5:7b`:

```ts
import { createAgent, createOpenAICompatibleModel } from "@belljar/sdk";

const model = createOpenAICompatibleModel({ baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" });
const agent = createAgent(session, model);
await session.goto(shop);
const { price } = await agent.extract<{ price: number }>("the price of the desk lamp", {
  type: "object",
  properties: { price: { type: "number" } },
  required: ["price"],
});
console.log(price); // 49
await agent.run("Open the order page", { maxSteps: 5 });
console.log((await session.act({ op: "extract", selector: "h1" })).value); // Order
```

The answer matches your schema or is refused, and a task that isn't finished throws. Whether it is the right price, or the task is really done, is still the model's word: check what matters, as the last line does. [What small models manage](docs/AGENT-TOOLS.md#with-your-own-model).

### 8. Ask a person

```ts
await session.goto(`${shop}/pay`);
const decision = await session.withHumanControl(async ({ url }) => {
  console.log(`Pay at ${url} and press Enter here`); // Pay at http://127.0.0.1:... and press Enter here
  for await (const _ of console) return "resume";
  return "cancel";
});
console.log(decision); // resume
```

The person gets the live page, and the agent can do nothing until you return `"resume"`. [Giving control away safely](docs/LOGINS.md#ask-a-person).

### 9. Use your Playwright code

```ts
import { chromium } from "playwright-core";

const { wsEndpoint, headers, release } = await session.attach({ compatibility: "playwright" });
const remote = await chromium.connectOverCDP(wsEndpoint, { headers });
const page = remote.contexts()[0]!.pages()[0]!;
await page.goto(shop);
await release();
await session.act({ op: "click", target: { name: "Order" } });
console.log((await session.act({ op: "extract", selector: "h1" })).value); // Order
```

`release()` gives control back, and Belljar goes on where Playwright stopped. [When its time runs out first](docs/SESSIONS.md#other-programs-on-the-same-browser).

### 10. Run it on a server

```bash
export BELLJAR_API_KEY=dev-secret
bun run belljar daemon --allow-loopback-egress &   # the flag lets it reach the shop on this machine
BELLJAR_ENDPOINT=http://127.0.0.1:8790 bun first.ts
```

```text
...
page "Practice shop" (http://127.0.0.1:4000/)
...
```

The script is the same, only its environment changes. `kill %1` stops the server. [Docker, systemd, several machines and limits](docs/DEPLOYMENT.md).

## When a step is refused

`goto()` and `act()` throw when something surely didn't happen, and say what to do about it. `agent.run()` throws when its task isn't finished.

```ts
await session.goto(`${shop}/order`);
const wrong = { op: "click", target: { role: "button", name: "Sent" } } as const;
await session.act(wrong).catch((error) => console.log(error.reason, error.message));
await session.goto("https://example.com").catch((error) => console.log(error.reason, error.message));
```

```text
target_not_found There is no button "Sent" on the page; there is button "Send". session.snapshot() shows what is on the page
origin_not_allowed https://example.com is not in this session's allow list (origin_not_allowed). To allow it, open the session with allow: ["https://example.com", ...]
```

**What may have worked doesn't throw.** The receipt of a step has an `effect`. `confirmed` means that Belljar saw it work. After anything else, look at the page before you repeat the step. [Every outcome](docs/STEPS.md#did-it-work).

## Where it is weaker

The first two are measured on one machine, [with commands to repeat them](docs/BENCHMARKS.md). In the same runs Belljar was faster than Playwright: 556 ms against 811 for a whole order in a new browser, and 228 against 537 when both are kept running.

- **It needs more memory.** Each session has a browser of its own: 229 MB for each further one, against 77 for a Playwright that shares one.
- **Long pages are cut** at 500 lines and controls, and say so. On a long Wikipedia article 13% of the words were missing until `maxNodes` was raised.
- **It is Chrome only,** and Windows is untested.
- **Sessions on one machine are no wall between customers** who don't trust each other. The [microVM sandbox](docs/SANDBOX.md) is meant for that, and still experimental.
- **Python and Go can't** record runs or work with a model.

## More

| You want to                                       | Read                                                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Look up a name in the TypeScript package          | [API](docs/API.md)                                                                                                   |
| Know every step, target and outcome               | [Steps](docs/STEPS.md)                                                                                               |
| Keep, copy, limit or share a session              | [Sessions](docs/SESSIONS.md)                                                                                         |
| Handle passwords, codes, logins and people        | [Logins](docs/LOGINS.md)                                                                                             |
| Connect an agent, use the shell or your own model | [Agent tools](docs/AGENT-TOOLS.md), and the [skill](skills/belljar/SKILL.md) for agents                              |
| Record a run and repeat it without a model        | [Recordings](docs/RECORDINGS.md)                                                                                     |
| Run it for a company                              | [Deployment](docs/DEPLOYMENT.md), [threat model](docs/ARCHITECTURE.md#threat-model-summary), [security](SECURITY.md) |
| Know how it looks to a site                       | [Stealth](docs/STEALTH.md)                                                                                           |
| Change it                                         | [Architecture](docs/ARCHITECTURE.md), [contributing](CONTRIBUTING.md), [third parties](THIRD_PARTY.md)               |

Belljar needs nothing from npm to run, which `bun run check:boundaries` enforces. It is made by the team behind [Peel](https://peel.sh) and needs none of its services. Apache License 2.0: [LICENSE](LICENSE), [NOTICE](NOTICE).
