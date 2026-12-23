// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { MAX_LEASE_TRACE_BYTES, MAX_TRACE_BYTES, MAX_TRACES_PER_LEASE } from "@belljar/contracts";
import { SecretVault } from "@belljar/engine";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import {
  parseAndVerifyTrace,
  scrubTraceUrl,
  type TraceActionEntry,
  TraceVerificationError,
} from "../src/trace.ts";
import { compileTrace } from "../src/workflow.ts";
import { handmade, node, SHOP } from "./trace-fixture.ts";

const keys = generateReceiptSigningKeyPair();

const reasonOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as { reason?: string }).reason ?? (error as { code?: string }).code ?? String(error);
  }
  return undefined;
};

async function shopping() {
  const trace = handmade({ traceId: "t-1" });
  trace.went(`${SHOP}/`);
  trace.saw([node("@e1", "button", "Buy")], { tree: 'button @e1 "Buy"' });
  trace.did(
    { op: "click", target: node("@e1", "button", "Buy"), expect: { request: { path: /\/api\/cart/ } } },
    {
      url: `${SHOP}/cart`,
      evidence: { requestMatched: { method: "POST", url: `${SHOP}/api/cart`, status: 200 } },
    },
  );
  trace.asked(`${SHOP}/api/items`, {
    requestHeaders: {
      Authorization: "Bearer s3cret",
      Cookie: "sid=abc",
      "X-Api-Key": "key-of-the-shop",
      Accept: "*/*",
    },
    responseHeaders: { "Set-Cookie": "sid=def", "content-type": "application/json" },
    responseBody: { items: [{ sku: "A1" }] },
  });
  return trace.sign(keys.privateKeyPem);
}

describe("the file", () => {
  test("says what happened, in order, without credentials", async () => {
    const { ndjson, entryCount, sha256 } = await shopping();
    expect(ndjson).not.toMatch(/s3cret|sid=|key-of-the-shop|authorization|cookie|x-api-key/i);
    const trace = parseAndVerifyTrace(ndjson, keys.publicKeyPem);
    expect(trace).toMatchObject({ keyPinned: true, sha256, header: { traceId: "t-1", principalId: "p1" } });
    expect(trace.entries.map(({ kind, seq }) => [seq, kind])).toEqual([
      [1, "navigate"],
      [2, "snapshot"],
      [3, "action"],
      [4, "http"],
    ]);
    expect(entryCount).toBe(5);
    expect(trace.entries[2]).toMatchObject({
      step: { op: "click", target: "@e1", expect: { request: { path: "/\\/api\\/cart/" } } },
      targetDescriptor: { role: "button", name: "Buy" },
      urlAfter: `${SHOP}/cart`,
    });
    expect(trace.entries[3]).toMatchObject({
      requestHeaders: { accept: "*/*" },
      responseBody: { items: [{ sku: "A1" }] },
    });
    expect(parseAndVerifyTrace(ndjson).keyPinned).toBe(false);
  });

  test("no byte of it can change, and only its signer's key opens it", async () => {
    const { ndjson } = await shopping();
    const codes = new Set<string | undefined>();
    for (let at = 0; at < ndjson.length; at++) {
      const flipped = String.fromCharCode(ndjson.charCodeAt(at) ^ 1);
      const changed = ndjson.slice(0, at) + flipped + ndjson.slice(at + 1);
      const code = reasonOf(() => parseAndVerifyTrace(changed, keys.publicKeyPem));
      if (!code) throw new Error(`a change at byte ${at} was accepted`);
      codes.add(code);
    }
    expect([...codes].sort()).toEqual(["invalid_format", "missing_signature", "signature_invalid"]);

    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
    const rsaPem = rsa.export({ type: "spki", format: "pem" }).toString();
    for (const key of [generateReceiptSigningKeyPair().publicKeyPem, rsaPem, "not a key"])
      expect(reasonOf(() => parseAndVerifyTrace(ndjson, key))).toBe("signature_invalid");
    const unsigned = `${ndjson.split("\n").slice(0, -2).join("\n")}\n`;
    expect(reasonOf(() => parseAndVerifyTrace(unsigned))).toBe("missing_signature");
    expect(() => parseAndVerifyTrace(ndjson.trimEnd())).toThrow(TraceVerificationError);
    expect(() => parseAndVerifyTrace("")).toThrow(TraceVerificationError);
  });

  test("a registered secret never reaches it, in any encoding, nor do credentials in URLs", async () => {
    const secret = "Tr0ub4dor&3>x";
    const vault = new SecretVault();
    vault.register("pw", secret, { allowedOrigins: [SHOP] });
    const trace = handmade({ vault, startUrl: `${SHOP}/cb?code=OAUTHCODE9` });
    trace.went(
      `${SHOP}/cb?code=OAUTHCODE9&page=2#access_token=FRAGTOKEN`,
      `https://user:pw1@shop.test/home?sig=SIG1`,
    );
    const encoded = [encodeURIComponent(secret), Buffer.from(secret).toString("base64url")];
    trace.saw([node("@e1", "link", `see ${SHOP}/x?session_id=LINKSESS`)], {
      tree: `textbox "${encoded.join(" ")}" href=${SHOP}/x?session_id=LINKSESS`,
    });
    trace.did({ op: "type", target: "@e1", text: secret, expect: { request: { path: new RegExp(secret) } } });
    trace.asked(`${SHOP}/api?access_token=tok123&q=1`, {
      requestHeaders: { "X-Amz-Security-Token": "amz1" },
    });
    const { ndjson } = await trace.sign();
    const leaks = [
      secret,
      ...encoded,
      "OAUTHCODE9",
      "FRAGTOKEN",
      "user:pw1",
      "SIG1",
      "LINKSESS",
      "tok123",
      "amz1",
    ];
    for (const leak of leaks) expect(ndjson).not.toContain(leak);
  });

  test("scrubTraceUrl redacts or strips credentials, and leaves other URLs alone", () => {
    const raw = "https://u:p@shop.test/cb?code=C1&page=2&X-Amz-Signature=S1&apikey=K1#id_token=T1&tab=a";
    expect(scrubTraceUrl(raw)).toBe(
      "https://shop.test/cb?code=%5BREDACTED%5D&page=2&X-Amz-Signature=%5BREDACTED%5D&apikey=%5BREDACTED%5D#id_token=%5BREDACTED%5D&tab=a",
    );
    expect(scrubTraceUrl(raw, "strip")).toBe("https://shop.test/cb?page=2#tab=a");
    for (const clean of [`${SHOP}/a?q=1&b=%20`, `${SHOP}/#/route`, "not a url"])
      expect(scrubTraceUrl(clean)).toBe(clean);
  });

  test("a big answer is cut, and calls that were lost are counted", async () => {
    const trace = handmade();
    trace.asked(`${SHOP}/big`, { responseBody: "x".repeat(70_000) });
    trace.lost(3);
    const signed = await trace.sign();
    const [big, gap] = parseAndVerifyTrace(signed.ndjson).entries;
    expect(big).toMatchObject({ responseBody: "x".repeat(65_536), responseBodyTruncated: true });
    expect(gap).toMatchObject({ kind: "gap", reason: "http_ring_overrun", dropped: 3 });
    expect(signed.droppedExchanges).toBe(3);
  });

  test("only GETs of JSON are kept, and those with a login only when that was wanted", async () => {
    for (const recordCredentialedGets of [false, true]) {
      const trace = handmade({ recordCredentialedGets });
      trace.asked(`${SHOP}/items`);
      trace.asked(`${SHOP}/order`, { method: "POST" });
      trace.asked(`${SHOP}/page`, { contentType: "text/html" });
      trace.asked(`${SHOP}/orders`, { authRequired: true });
      const { entries } = parseAndVerifyTrace((await trace.sign()).ndjson);
      const kept = entries.map((entry) => entry.kind === "http" && [entry.url, entry.credentialed]);
      expect(kept).toEqual([
        [`${SHOP}/items`, undefined],
        ...(recordCredentialedGets ? [[`${SHOP}/orders`, true]] : []),
      ]);
    }
  });
});

test("an action names its element, however it was given, until the page changes", async () => {
  const trace = handmade();
  trace.saw([node("@e1", "button", "Buy now"), node("@e2", "link"), node("@e3", "button", "Sell")]);
  trace.did({ op: "click", target: "@e1" });
  trace.did({ op: "click", target: node("@e2", "link") });
  trace.tracer.found(node("@e9", "button", "Buy later"));
  trace.did({ op: "click", target: { role: "button", name: "Buy" } });
  trace.did({ op: "click", target: { role: "button" } });
  trace.did({ op: "click", target: { x: 1, y: 2 } });
  trace.did({ op: "click", target: "#css" });
  trace.went(`${SHOP}/next`);
  trace.did({ op: "click", target: "@e1" });
  const { entries } = parseAndVerifyTrace((await trace.sign()).ndjson);
  const actions = entries.filter((entry): entry is TraceActionEntry => entry.kind === "action");
  expect(actions.map(({ targetDescriptor }) => targetDescriptor)).toEqual([
    { role: "button", name: "Buy now" },
    { role: "link" },
    // As it was found on the page of that moment, not as it was asked for or as a snapshot has it.
    { role: "button", name: "Buy later" },
    ...[undefined, undefined, undefined, undefined],
  ]);
});

describe("limits", () => {
  const megabyte = "é".repeat(512 * 1024);

  test("a full recording ends where it was full, says how much is missing, and is not replayed", async () => {
    const trace = handmade();
    for (let id = 1; id <= 40; id++) trace.saw([], { snapshotId: id, tree: megabyte });
    // This would still fit, but it would hide the hole before it.
    trace.went(`${SHOP}/late`);
    const signed = await trace.sign();
    expect(Buffer.byteLength(signed.ndjson)).toBeLessThanOrEqual(MAX_TRACE_BYTES);
    expect(signed.ndjson).not.toContain("/late");
    const { entries } = parseAndVerifyTrace(signed.ndjson, signed.publicKeyPem);
    const kept = entries.flatMap((entry) => (entry.kind === "snapshot" ? [entry.snapshotId] : []));
    expect(kept.length).toBeGreaterThan(10);
    expect(kept).toEqual(kept.map((_, index) => index + 1));
    const dropped = 41 - kept.length;
    expect(entries.at(-1)).toMatchObject({ kind: "gap", reason: "size_limit", dropped });
    expect(signed.droppedEntries).toBe(dropped);
    expect(reasonOf(() => compileTrace(signed))).toBe("incomplete_trace");
  });

  const start = (tracer: ReturnType<typeof handmade>["tracer"], traceId?: string) =>
    tracer.start({ traceId }, { principalId: "p", startUrl: SHOP });

  test("one runs at a time, an id is used once, and finished ones stay", async () => {
    const { tracer } = handmade({ traceId: "rec-0" });
    expect(reasonOf(() => start(tracer, "other"))).toBe("trace_already_active");
    await tracer.stop();
    await expect(tracer.stop()).rejects.toThrow("already stopped");
    expect(reasonOf(() => start(tracer, "rec-0"))).toBe("trace_already_exists");
    for (let i = 1; i < MAX_TRACES_PER_LEASE; i++) {
      start(tracer, `rec-${i}`);
      await expect(tracer.stop(undefined, "rec-0")).rejects.toThrow("already stopped");
      await tracer.stop();
    }
    expect(reasonOf(() => start(tracer))).toBe("trace_limit_exceeded");
    expect(tracer.active).toBeUndefined();
    expect(tracer.finished.map(({ summary }) => summary.traceId)).toEqual(
      Array.from({ length: MAX_TRACES_PER_LEASE }, (_, i) => `rec-${i}`),
    );
  });

  test("a session never holds more than its share, and closing a full recording is quick", async () => {
    const { tracer } = handmade();
    const stops: number[] = [];
    do {
      for (let id = 0; id < 20; id++)
        tracer.saw({ url: SHOP, snapshotId: id, tree: megabyte, estimatedTokens: 1 } as never);
      const before = performance.now();
      expect((await tracer.stop()).summary.droppedEntries).toBeGreaterThan(0);
      stops.push(performance.now() - before);
    } while (reasonOf(() => start(tracer)) === undefined);
    const held = tracer.finished.reduce((sum, { file }) => sum + file.byteLength, 0);
    expect(held).toBeLessThanOrEqual(MAX_LEASE_TRACE_BYTES);
    expect(held).toBeGreaterThan(MAX_LEASE_TRACE_BYTES - 2 * MAX_TRACE_BYTES);
    // It holds up everyone else on the daemon meanwhile.
    expect(Math.min(...stops)).toBeLessThan(250);
  });
});
