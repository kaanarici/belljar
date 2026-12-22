// SPDX-License-Identifier: Apache-2.0
// Every self-contained TypeScript sample in the published guides must compile against the current SDK.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = join(import.meta.dir, "..");
const GUIDES = ["README.md", "skills/belljar/SKILL.md"];

test("published TypeScript samples compile", () => {
  const samples = new Map<string, string>();
  for (const guide of GUIDES) {
    const text = readFileSync(join(root, guide), "utf8");
    for (const [i, match] of [...text.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].entries()) {
      const code = match[1] ?? "";
      // Fragments continue an earlier sample; a sample with imports is what a reader saves and runs.
      if (code.includes('from "@belljar/sdk"')) samples.set(join(root, `${guide}.sample-${i + 1}.ts`), code);
    }
  }
  expect(samples.size).toBeGreaterThanOrEqual(6);

  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const compilerOptions = { ...options, noEmit: true, noUnusedLocals: false, incremental: false };
  const host = ts.createCompilerHost(compilerOptions);
  const { readFile, fileExists } = host;
  host.readFile = (path) => samples.get(path) ?? readFile(path);
  host.fileExists = (path) => samples.has(path) || fileExists(path);
  const program = ts.createProgram([...samples.keys()], compilerOptions, host);
  const problems = [...samples.keys()].flatMap((path) =>
    ts.getPreEmitDiagnostics(program, program.getSourceFile(path)).map((d) => {
      const line =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
      return `${path.slice(root.length + 1)}:${line} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
    }),
  );
  expect(problems).toEqual([]);
}, 60_000);
