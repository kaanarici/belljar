// SPDX-License-Identifier: Apache-2.0
// Keep later evidence even when an earlier check fails. No retries or best-of runs.
export async function runChecks(run: (args: string[]) => Promise<number>): Promise<string[]> {
  const failed: string[] = [];
  for (const name of [
    "type-check",
    "lint",
    "check:boundaries",
    "check:docs",
    "check:sdks",
    "build",
    "test",
    "jobs",
    "doctor",
    "oracle",
    "eval",
  ]) {
    const args = name === "oracle" ? [name, "--", "--strict"] : [name];
    if ((await run(args)) !== 0) failed.push(name);
  }
  return failed;
}

if (import.meta.main) {
  const failed = await runChecks(
    (args) => Bun.spawn([process.execPath, "run", ...args], { stdout: "inherit", stderr: "inherit" }).exited,
  );
  if (failed.length) {
    console.error(`[quality] HOLD. Failed checks: ${failed.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("[quality] Automated checks passed. Independent release review still required.");
  }
}
