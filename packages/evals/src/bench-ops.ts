// SPDX-License-Identifier: Apache-2.0
import type { BrowserSession } from "@belljar/sdk";

export async function measureRuntimeOps(session: BrowserSession, origin: string, iterations: number) {
  const snapshotSamples: number[] = [];
  const tokenSamples: number[] = [];
  const clickSamples: number[] = [];
  const fillSamples: number[] = [];
  const typeSamples: number[] = [];
  const batch5Samples: number[] = [];
  const nav = await session.goto(`${origin}/bench`, { waitUntil: "load" });
  if (nav.receipt.outcome !== "ok") throw new Error("Benchmark navigation failed");
  const initialSnap = await session.snapshot();
  const searchRef = Object.values(initialSnap.nodes).find((n) => n.name === "Search")?.ref ?? "#search";
  const noteRef = Object.values(initialSnap.nodes).find((n) => n.name === "Note")?.ref ?? "#note";
  const catRef = Object.values(initialSnap.nodes).find((n) => n.role === "combobox")?.ref ?? "#category";
  const applyRef =
    Object.values(initialSnap.nodes).find((n) => n.name === "Apply Filter")?.ref ?? "#apply-btn";

  for (let i = 0; i < iterations; i++) {
    const snap = await session.snapshot();
    snapshotSamples.push(snap.snapshotMs);
    tokenSamples.push(snap.estimatedTokens);

    const fillRes = await session.run([{ op: "fill", target: searchRef, value: `query-${i}` }]);
    fillSamples.push(fillRes.steps[0]?.durationMs ?? fillRes.totalMs);

    const typeRes = await session.run([
      { op: "fill", target: noteRef, value: "" },
      { op: "type", target: noteRef, text: `note-${i}` },
    ]);
    typeSamples.push(typeRes.steps[1]?.durationMs ?? typeRes.totalMs);

    const clickRes = await session.run([{ op: "click", target: applyRef }]);
    clickSamples.push(clickRes.steps[0]?.durationMs ?? clickRes.totalMs);

    const batch5 = await session.run([
      { op: "fill", target: searchRef, value: `batch-${i}` },
      { op: "fill", target: noteRef, value: `fast-${i}` },
      { op: "select", target: catRef, value: "api" },
      { op: "click", target: applyRef },
      { op: "extract", selector: "#bench-output" },
    ]);
    if (
      !fillRes.ok ||
      !typeRes.ok ||
      !clickRes.ok ||
      !batch5.ok ||
      batch5.steps[4]?.value !== `applied:${2 * (i + 1)}:batch-${i}:fast-${i}:api`
    ) {
      throw new Error(`Benchmark iteration ${i + 1} failed to apply the expected filter`);
    }
    batch5Samples.push(batch5.totalMs);
  }
  return { snapshotSamples, tokenSamples, clickSamples, fillSamples, typeSamples, batch5Samples };
}
