// SPDX-License-Identifier: Apache-2.0
// Turns the modules that run in the page into the text that is sent there. From a clone that happens once per
// process, when a page is first used, so an edit is never behind. Releases carry the finished text.
import { fileURLToPath } from "node:url";
import { BUILT } from "./built-page-code.ts";

/**
 * Page code: a module whose exports stay in Belljar's world of a document under `name`. `F` is what it exports, so
 * that a call with a wrong name or a wrong argument does not get past the type checker.
 */
export interface PageModule<F = unknown> {
  readonly name: string;
  /** Its source file. */
  readonly entry: URL;
  /** A module that is there already when this one is installed. What it exports is imported from it, not sent again. */
  readonly needs?: PageModule;
  /** Nothing it does changes the page, so a session that may only look can call it. */
  readonly isReadOnly?: boolean;
  /** Only there for the type checker. */
  readonly exports?: F;
}
/** What can be called: the exports that take one argument, or none. */
export type OpOf<F> = { [K in keyof F]: F[K] extends (args: never) => unknown ? K : never }[keyof F] & string;
export type ArgsOf<F, K extends keyof F> = F[K] extends (...args: infer A) => unknown ? A[0] : never;
/** It comes back as JSON. */
export type AnswerOf<F, K extends keyof F> = F[K] extends (...args: never) => infer R ? Awaited<R> : never;

export const placeOf = (name: string): string => `globalThis[Symbol.for("belljar.isolated.${name}")]`;

/** Statements that install a module. */
export async function bundlePageCode({ name, entry, needs }: PageModule): Promise<string> {
  const [main, needed] = [fileURLToPath(entry), needs && fileURLToPath(needs.entry)];
  const { outputs } = await Bun.build({
    entrypoints: ["belljar:install"],
    format: "iife",
    target: "browser",
    minify: { whitespace: true, syntax: true },
    plugins: [
      {
        name: "belljar",
        setup(build) {
          build.onResolve({ filter: /^belljar:install$/ }, () => ({ path: "install", namespace: "belljar" }));
          build.onLoad({ filter: /.*/, namespace: "belljar" }, () => ({
            loader: "ts",
            contents: `import * as all from ${JSON.stringify(main)};${placeOf(name)}=Object.freeze({...all});`,
          }));
          if (!needs || !needed) return;
          const shared = needed.slice(0, needed.lastIndexOf("/") + 1);
          build.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
            if (path === needed) {
              const { exports } = new Bun.Transpiler({ loader: "ts" }).scan(await Bun.file(path).text());
              const contents = `export const {${exports}} = ${placeOf(needs.name)};`;
              return { loader: "js", contents };
            }
            if (path.startsWith(shared) && path !== main)
              throw new Error(`${name} gets ${path} through ${needed}, or the page would get it twice`);
            return undefined;
          });
        },
      },
    ],
  });
  const [code] = outputs;
  if (!code) throw new Error(`page code "${name}" was not built`);
  return (await code.text()).trim();
}

const texts = new Map<string, Promise<string>>();
async function findPageCode(module: PageModule): Promise<string> {
  if (!BUILT) return bundlePageCode(module);
  const text = BUILT[module.name];
  if (text === undefined) throw new Error(`this release was built without the page code "${module.name}"`);
  return text;
}
/** The same as `bundlePageCode`, but worked out once. */
export function pageCode(module: PageModule): Promise<string> {
  const { name } = module;
  let text = texts.get(name);
  if (!text) {
    text = findPageCode(module);
    texts.set(name, text);
  }
  return text;
}
