# Recordings

Record what a session does, repeat it without a model, or keep it for later. The samples go below the line that opens the session in the [first sample](../README.md#1-read-a-page), with the practice shop running (`bun run shop`).

## Record once, repeat without a model

```ts
import { compileTrace } from "@belljar/sdk";

const recording = session.startTraceRecording({ traceId: "order" });
await session.goto(`${shop}/order`);
await session.act({ op: "fill", target: { name: "Name" }, value: "Ada" });
await session.act({ op: "click", target: { name: "Send" } });
const trace = await recording.stop();

const workflow = compileTrace(trace);
const again = await workflow.run({ session, egressPolicy: { allowLoopbackOrigins: [shop] } });
console.log(again.stepsExecuted, "steps without a model"); // 3 steps without a model
```

`egressPolicy` says what the replay may reach: `allowedOrigins` for sites, `allowLoopbackOrigins` for this machine.

- **It finds controls by role and name,** and stops where the page is no longer the same.
- **It fills no secret** unless you allow that.
- **JSON that the page only read** is fetched directly, without the browser.
- `workflow.toTypeScript()` writes the same steps as code.
- **A recording is signed.** `recording.stop(privateKeyPem)` signs it with your own Ed25519 key. For a file from disk, pass the public key to `parseAndVerifyTrace(ndjson, publicKeyPem)` before `compileTrace()`.

In the shell: `belljar browse trace start` and `stop --out run.belljartrace`, then `belljar trace replay`. `belljar view run.belljartrace` shows it as a page.

**Limits.** A session keeps 16 finished recordings, 64 MiB in all, and drops none: when it is full, the next one is refused before it starts, with `TraceRefusedError`. One recording grows to 16 MiB. After that `stop()` still returns it, with `droppedEntries`, and `compileTrace()` refuses it as `incomplete_trace`. A `traceId` can't be used twice.

## Read it after the session

`listTraces()` and `downloadTrace()` work until the session closes. On a server that has storage, the recording and the first 16 downloads stay readable with the API key. Start every daemon and router with the same `--artifact-store-dir <dir>`, or `--artifact-store-s3-bucket <name>` for S3, R2 or MinIO. This program needs `BELLJAR_ENDPOINT` and `BELLJAR_API_KEY`:

```ts
import { createBrowser } from "@belljar/sdk";

const shop = "http://127.0.0.1:4000";
await using browser = createBrowser();
const session = await browser.open({ allow: [shop] });
const { leaseId } = session.lease;

const recording = session.startTraceRecording({ traceId: "visit" });
await session.goto(shop);
const { publicKeyPem } = await recording.stop();
await session.close();

const kept = await browser.downloadLeaseTrace(leaseId, "visit", "./visit.belljartrace", { publicKeyPem });
console.log(kept.path); // ./visit.belljartrace
```

`belljar trace compile` and `replay` need that `publicKeyPem` too, so keep it beside the file. `browser.listLeaseDownloads(leaseId)` and `downloadLeaseArtifact()` do the same for files the page downloaded.

## Video

A recording holds what the agent did, not what a person did in a live view. For that, `session.startRecording()` films every tab until `stopRecording()`, and leaves out pictures in which a secret can be read. `belljar browse recording export` makes an MP4 of it, with `ffmpeg` installed.
