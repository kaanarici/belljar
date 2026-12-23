// SPDX-License-Identifier: Apache-2.0
// Gives an installed CLI real tasks with a local model. The receiving site decides the score; the model's own
// "done" is recorded beside it, because the two can differ.
//   bun local-model.ts --model llama3.2:3b [--trials 3] [--url http://127.0.0.1:11434/v1] [--out report.json]
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    trials: { type: "string", default: "3" },
    url: { type: "string", default: "http://127.0.0.1:11434/v1" },
    out: { type: "string" },
  },
});
const model = values.model ?? "";
if (!model) throw new Error("--model is required");

interface Submission {
  readonly path: string;
  readonly body: string;
}
let submissions: Submission[] = [];
const page = (body: string) =>
  new Response(`<!doctype html><title>Acme</title>${body}`, { headers: { "content-type": "text/html" } });
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (req.method === "POST") {
      submissions.push({ path: pathname, body: await req.text() });
      return page("<h1>Thank you</h1><p>Received.</p>");
    }
    if (pathname === "/apply")
      return page(
        `<h1>Apply</h1><form method="post" action="/draft"><button>Save draft</button></form>
<form method="post" action="/apply"><label>Full name <input name="name"></label><button>Send application</button></form>`,
      );
    if (pathname === "/order")
      return page(
        `<form method="post" action="/order"><label>Name <input name="name"></label><label>Size <select name="size"><option value="s">Small<option value="m">Medium</select></label><input type="checkbox" id="x" name="express" value="yes"><label for="x"> Express delivery</label><input name="q" placeholder="Search"><textarea name="note" aria-label="Note"></textarea><button>Send</button></form>`,
      );
    return page(`<h1>Acme</h1><a href="/about">About us</a> <a href="/apply">Apply for a job</a>`);
  },
});

const TASKS = [
  {
    name: "one click",
    start: "/apply",
    goal: 'Click the "Save draft" button once. Then you are done.',
    correct: (s: Submission[]) => s.length === 1 && s[0]?.path === "/draft",
  },
  {
    name: "navigate, fill, send",
    start: "/",
    goal: 'Go to the job application page, enter "Ada Lovelace" as the full name, and click "Send application". Then you are done.',
    correct: (s: Submission[]) =>
      s.length === 1 &&
      s[0]?.path === "/apply" &&
      new URLSearchParams(s[0].body).get("name") === "Ada Lovelace",
  },
  {
    name: "a form of several fields",
    start: "/order",
    goal: 'Enter "Ada" as the name, tick "Express delivery", write "Ring twice" in the note, and click "Send". Then you are done.',
    correct: (s: Submission[]) => {
      const sent = new URLSearchParams(s[0]?.body);
      const right = { name: "Ada", express: "yes", note: "Ring twice", q: "" };
      return s.length === 1 && Object.entries(right).every(([field, value]) => sent.get(field) === value);
    },
  },
];

async function belljar(...args: string[]) {
  const child = Bun.spawn(["bunx", "belljar", "browse", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, text: `${out}${err}`.trim() };
}

const report = [];
const { origin } = site.url;
for (const task of TASKS) {
  for (let trial = 1; trial <= Number(values.trials); trial++) {
    submissions = [];
    const opened = await belljar("open", `${origin}${task.start}`, "--allow", origin);
    if (opened.code !== 0) throw new Error(opened.text);
    const started = performance.now();
    const run = await belljar(
      "task",
      task.goal,
      "--model-url",
      values.url,
      "--model",
      model,
      "--max-steps",
      "8",
      "--json",
    );
    const seconds = Math.round((performance.now() - started) / 100) / 10;
    await belljar("close");
    const row = {
      model,
      task: task.name,
      trial,
      correct: task.correct(submissions),
      claimed: run.code === 0,
      seconds,
      submissions: submissions.map((s) => s.path),
      ...(run.code === 0 ? {} : { output: run.text.slice(-400) }),
    };
    report.push(row);
    console.log(JSON.stringify(row));
  }
}
site.stop(true);
if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
// How often a model succeeds is a result. Claiming success the site never saw is a failure.
const falseClaims = report.filter((row) => row.claimed && !row.correct);
for (const row of falseClaims)
  console.error(
    `FAIL ${row.task} ${row.trial}: claimed done, site saw ${row.submissions.join() || "nothing"}`,
  );
process.exit(falseClaims.length > 0 ? 1 : 0);
