# Names in `@belljar/sdk`

Everything the TypeScript package exports, and what it is for. Nothing else in it is public: `bun test tests/api-names.test.ts` fails when this page and the package differ. The [README](../README.md) shows them at work.

## Start here

| Name                                         | What it is                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `createBrowser`                              | Starts here. Opens sessions in Chrome on this machine, or on a server when `BELLJAR_ENDPOINT` or `endpoint` names one.          |
| `BelljarBrowser`                             | What `createBrowser()` returns: `open()`, `attachSession(id)`, `listSessions()`, `fetch()`, `close()`, and what a server keeps. |
| `BrowserSession`                             | What `open()` returns. `session.id` names it to `attachSession()`, `belljar view` and the audit log.                            |
| `CreateBrowserOptions`, `OpenSessionOptions` | The options of both. One that does not exist is refused by its name.                                                            |
| `EgressPolicy`                               | The long form of `allow`: read-only, a byte limit, redirects.                                                                   |
| `SessionHooks`                               | What `session.use()` takes: your code before and after each step, and for each request.                                         |

## Steps and pages

| Name                               | What it is                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `ActionStep`                       | A step for `act()` and `run()`, such as `{ op: "click", target: { name: "Send" } }`.               |
| `ActionTarget`                     | What a step aims at: a name, a role with a name, a ref or a CSS selector.                          |
| `ActOptions`                       | What `act()` takes besides the step. `throwOnRefusal: false` returns failures instead of throwing. |
| `ActReceipt`, `BatchActionReceipt` | What came of a step, or of several.                                                                |
| `PageSnapshot`, `SnapshotOptions`  | The page as text with refs, and how to ask for it.                                                 |
| `applySnapshotTokenBudget`         | Cuts a snapshot down to about so many tokens, for a model of yours.                                |

## A model at work

```ts
import { createAgent, createBrowser, createOpenAICompatibleModel } from "@belljar/sdk";

const model = createOpenAICompatibleModel({ baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" });
await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });
await session.goto("https://news.ycombinator.com");

const agent = createAgent(session, model);
await agent.run("Open the comments of the top story", { maxSteps: 5 });
const { title } = await agent.extract<{ title: string }>("the title of the story", {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
});
console.log(title);
```

| Name                                                | What it is                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createAgent`                                       | One object for everything a model does with a session.                                                                                                                                                                                                                                                     |
| `Agent`                                             | `run(goal)` works towards a goal. `act(instruction)` takes one step, `observe(instruction)` lists the steps that would fit, `extract(instruction, schema)` returns data in the form of a JSON schema (one from `z.toJSONSchema()` works), and `replay()` takes the steps of `act` again without the model. |
| `AgentOptions`, `AgentRunOptions`, `AgentRunResult` | `authorizeSecrets`, `budget`, `cache`, `judge` and `maxSteps` for all of it, `schema`, `signal` and `followUps` for one run, and how it ended.                                                                                                                                                             |
| `createOpenAICompatibleModel`                       | A model behind an OpenAI-style address: Ollama, vLLM, LM Studio or a provider.                                                                                                                                                                                                                             |
| `ModelPort`                                         | What to write for any other model: an `id` and `complete(messages)`.                                                                                                                                                                                                                                       |
| `createModelJudge`                                  | For `judge`: a model that looks whether the goal was really reached.                                                                                                                                                                                                                                       |
| `ActionCache`                                       | For `cache`: repeats the steps that worked for a goal, without the model.                                                                                                                                                                                                                                  |
| `SpendingCapLedger`, `modelPricingFromUsd`          | For `budget`: the most all calls together may cost, and what a million tokens cost.                                                                                                                                                                                                                        |

## Copies of a session

| Name            | What it is                                                                    |
| --------------- | ----------------------------------------------------------------------------- |
| `branchSession` | Runs several ideas at once, each in its own copy, and returns how each ended. |
| `raceSession`   | The same, but the first that succeeds wins and the others are closed.         |

## Records

| Name                            | What it is                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `compileTrace`                  | Makes a recording into steps that `workflow.run()` repeats without a model.                                  |
| `parseAndVerifyTrace`           | Reads a recording from a file and checks its signature.                                                      |
| `generateReceiptSigningKeyPair` | A key of your own, to sign recordings and receipts with.                                                     |
| `verifyReceipt`                 | Checks a receipt from `session.issueSignedReceipt()`.                                                        |
| `replayApiEndpoint`             | Makes a call the page made again, without the page. `session.exportApiSpec()` lists them.                    |
| `qualifyGraduatedRead`          | Checks that a recording only reads, so that `browser.registerGraduatedRead()` can repeat it over plain HTTP. |
| `verifyWebhookSignature`        | Checks that a webhook came from your server.                                                                 |

## Errors

Every one is a `BelljarError` with a `code`. What surely did not happen throws; what may have happened comes back in the receipt.

| Name                                      | When                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------ |
| `BelljarError`                            | All of the others.                                                             |
| `ActionRefusalError`                      | A step was refused or failed. It has the `receipt`, a `reason` and what to do. |
| `EgressRefusedError`                      | The site is not in `allow`. An `ActionRefusalError` too.                       |
| `ActionUnknownAfterDispatchError`         | Nobody can say whether it happened. Look at the page before you repeat it.     |
| `AgentError`                              | The model did not answer, or answered something that does not fit.             |
| `AgentRunError`                           | `agent.run()` did not reach its goal. `result` has every step.                 |
| `BudgetExceededError`                     | The next call to the model could cost more than is left.                       |
| `SecretVaultError`                        | A secret is empty, too short, unknown, or not for this site.                   |
| `ProfileRefusedError`                     | A login could not be saved, or somebody saved it since.                        |
| `TraceRefusedError`                       | A recording could not start, or does not fit any more.                         |
| `LeaseRefusedError`                       | Every browser is busy. `open({ waitMs })` waits for one.                       |
| `LeaseExpiredError`, `SessionClosedError` | The session is over, and why.                                                  |
| `SessionsLeftOpenError`                   | `browser.close()` could not end every session.                                 |
| `RemoteHttpError`                         | Anything else a server refused.                                                |
