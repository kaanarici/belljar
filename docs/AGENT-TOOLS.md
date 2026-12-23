# Agent tools

Belljar for a coding agent over MCP, in the shell, and with a model of your own. The shell samples use the practice shop (`bun run shop`).

`belljar` is the command line. In a clone it is `bun run belljar`; to type just `belljar` from any folder, run `(cd packages/cli && bun link)` once.

## In the shell

`belljar open <url>` prints one page and is gone. `belljar browse` keeps a browser open from one command to the next:

```bash
belljar browse open http://127.0.0.1:4000/order
belljar browse fill --name Name Ada
belljar browse click --name Send
belljar browse text h1
belljar browse close
```

```text
Opened http://127.0.0.1:4000/order (session=default, status=200)
Filled "Name" (effect=confirmed)
Clicked "Send" (effect=confirmed, url=http://127.0.0.1:4000/order)
Thank you, Ada
Closed session "default"
```

- `belljar browse --help` lists the commands, and each has its own `--help`. `--json` prints everything there is to know.
- A session reaches the site it was opened on. To let it reach others, list all of them: `--allow https://a.example --allow https://b.example`.
- `--session <name>` keeps several apart. It belongs to a private server that ends a minute after the last session.
- A step that was refused or failed exits with 1. One that was sent exits with 0, also when a question it raised was answered no: its `effect` says whether it worked. The other codes are in `belljar browse --help`.

## Over MCP

`belljar mcp` gives any MCP client browsers of its own. For Claude Code, run this in the clone:

```bash
claude mcp add belljar -- bun "$PWD/packages/cli/src/cli.ts" mcp
```

Codex takes the same after `codex mcp add belljar --`. For Cursor, Claude Desktop and others, `belljar mcp --print-config` prints the JSON to paste. Options go after `mcp`:

- `--secrets-file secrets.json`: [passwords](#passwords), keys and one-time codes.
- `--allow https://app.example.com`: the most that any session may reach. Without it, `browser_open` has to say. An agent that knows the name of one of your [saved logins](LOGINS.md#stay-signed-in) can use it, so name the sites here if it should not reach all of them.
- `--allow-eval`: lets the agent run JavaScript on the page. It is off by default.
- `--allow-dynamic-mutations`: offers the forms of a site as tools. JSON addresses that a site was seen to read are offered without it.

The tool list stays under 10,000 characters, and [a test](../packages/cli/test/first-hour.test.ts) keeps it there. Answers are short unless the agent asks for more: `browser_open` gives the address, title and status, and `snapshot: true` adds the page.

The [skill](../skills/belljar/SKILL.md) teaches an agent all of this. `belljar skill` prints it:

```bash
mkdir -p .agents/skills/belljar && belljar skill > .agents/skills/belljar/SKILL.md
```

## Passwords

Describe them in a file that only you can read (`chmod 600 secrets.json`). The value itself stays in an environment variable:

```json
{ "secrets": [{ "name": "pw", "env": "APP_PASSWORD", "allowedOrigins": ["https://app.example.com"] }] }
```

In the shell:

```bash
belljar browse open http://127.0.0.1:4000/login --secrets-file secrets.json
belljar browse fill --name Password --secret pw
belljar browse close
```

```text
Opened http://127.0.0.1:4000/login (session=default, status=200, secrets=pw)
Filled "Password" (effect=confirmed)
Closed session "default"
```

Over MCP, start the server with `--secrets-file secrets.json`. The agent calls `browser_fill_secret` with `"secret": "pw"` and never sees the value. For a one-time code, add `"type": "totp"` and give it the base32 seed. [What is hidden, and what is not](LOGINS.md#secrets).

## With your own model

Belljar brings no model and never calls one you didn't name. [The sample](../README.md#6-and-7-get-data-or-a-whole-task-done-with-your-own-model) uses `createAgent(session, model)`, which can:

|                                |                                              |
| ------------------------------ | -------------------------------------------- |
| `extract(instruction, schema)` | Return data that matches a JSON schema       |
| `run(goal, { maxSteps })`      | Work towards a goal, step by step            |
| `act(instruction)`             | Take one step                                |
| `observe(instruction)`         | List steps that would fit, and take none     |
| `replay(steps)`                | Take recorded steps again, without the model |

```ts
import { createAgent, createOpenAICompatibleModel } from "@belljar/sdk";

const model = createOpenAICompatibleModel({ baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" });
const agent = createAgent(session, model);
await session.goto(shop);
const [first] = await agent.observe("the link to the order page");
console.log(first?.step.op); // click
const { receipt } = await agent.act("open the order page");
console.log(receipt.effect); // confirmed
```

The model proposes, and Belljar checks each step against the page and takes it. If several controls fit, the step is refused and not guessed. A task that doesn't get to its goal throws an `AgentRunError`, whose `result` has every step. One that does is still the model's claim: look at the page when it matters.

The shell has the same as `browse extract`, `task`, `do`, `observe` and `replay`:

```bash
export BELLJAR_MODEL_URL=http://localhost:11434/v1 BELLJAR_MODEL=qwen2.5:7b
echo '{"type":"object","properties":{"price":{"type":"number"}},"required":["price"]}' > price.json
belljar browse open http://127.0.0.1:4000
belljar browse extract "the price of the desk lamp" --schema price.json
belljar browse do "open the order page"
belljar browse close
```

```text
Opened http://127.0.0.1:4000/ (session=default, status=200)
{
  "price": 49
}
click @e2 (effect=confirmed, url=http://127.0.0.1:4000/order)
Closed session "default"
```

**What small models manage.** In our trials on a 4-core server without a GPU, `qwen2.5:7b` finished a click and a three-step form every time, in 15 to 42 s each. A 3B model managed single clicks only.

**With OpenAI or Anthropic,** [examples/llm/](../examples/llm/) has programs to run, among them a loop that sends the model only what changed on the page.

## What each client can do

|                                                           | TypeScript | Shell          | MCP | Python, Go |
| --------------------------------------------------------- | ---------- | -------------- | --- | ---------- |
| Read, act, tabs, pictures, files                          | yes        | yes            | yes | yes        |
| Secrets, saved logins                                     | yes        | yes            | yes | yes        |
| Pause for a person                                        | yes        | without a link | yes | yes        |
| Record a run                                              | yes        | yes            | yes | no         |
| Work with your model                                      | yes        | yes            | yes | no         |
| [Workspaces](DEPLOYMENT.md): files that outlive a session | yes        | yes            | no  | no         |

`session.capabilities()`, `belljar browse capabilities` and `browser_sessions` with a `sessionId` say what the session at hand can do, and why not the rest.
