// SPDX-License-Identifier: Apache-2.0
// No em dashes in Markdown and HTML, and every link to a file of this repository leads to one.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const { stdout } = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "*.md", "*.html"]);
const wrong: string[] = [];
for (const file of stdout.toString().split("\n").filter(existsSync)) {
  const text = readFileSync(file, "utf8");
  if (text.includes("\u2014")) wrong.push(`${file}: an em dash`);
  for (const [, link = ""] of text.matchAll(/\]\((?!\w+:|#)([^)#\s]+)/g))
    if (!existsSync(resolve(dirname(file), link))) wrong.push(`${file}: no file ${link}`);
}
if (wrong.length) {
  console.error(wrong.join("\n"));
  process.exit(1);
}
