// SPDX-License-Identifier: Apache-2.0
// What `belljar browse` says about its commands: a line for each, and the rest with the command's own `--help`.
import { helpOf, type Options } from "./command.ts";

const TARGET = `A target is a control by its name, as it is on the page now: --name Send, with --role button if several fit.
Or an @eN ref from the last snapshot, a CSS selector, or a point in the screenshot: 120,80.`;
const KEYED = `With --key the daemon writes the step down before it takes it, and takes it only once under that key, also when
its answer got lost (exit code 4). It needs --expect-text or --expect-url, which prove that it worked.`;
const MODEL = `The model is any OpenAI-compatible one: --model-url and --model, or BELLJAR_MODEL_URL, BELLJAR_MODEL,
BELLJAR_MODEL_API_KEY_FILE and BELLJAR_MODEL_TIMEOUT_MS. There is none unless you name one.`;
const PAUSE = "Until it is taken back every step is refused. This does not give a person a page to work on.";

/** In the order they are shown. */
const COMMANDS: Readonly<Record<string, readonly [about: string, more?: string]>> = {
  open: [
    "Open a page, in a browser that stays open for the next commands",
    `It reaches the site of <url> and no other, unless --allow lists those it may. Private and cloud-metadata addresses
stay blocked, also with '*'. The list cannot grow later.

--profile keeps you signed in from one session to the next: open with a name, sign in, then belljar browse save-profile.

--secrets-file is a file only you can read (chmod 600), such as:
  {"secrets":[{"name":"pw","env":"APP_PASSWORD","allowedOrigins":["https://app.example.com"]}]}
Then: belljar browse fill --name Password --secret pw`,
  ],
  goto: ["Go to another page", "It gets 30 seconds to load."],
  snapshot: [
    "Print the page as text, with an @eN ref for each control",
    `Of a long page it prints 500 lines and controls, from the screen on, and says what it left out.
--search, --query and --max-nodes read up to 10000.`,
  ],
  text: ["Print the text of the page, or of what a CSS selector matches"],
  click: ["Click a control: click --name Send", `${TARGET}\n\n${KEYED}`],
  drag: ["Drag one thing onto another: drag --name Write --to-name Done", `${TARGET}\n\n${KEYED}`],
  fill: ["Fill in a field: fill --name Email ada@example.com", `${TARGET}\n\n${KEYED}`],
  type: ["Type into a field key by key", `${TARGET}\n\n${KEYED}`],
  select: ["Choose an option, or several where the list takes them", `${TARGET}\n\n${KEYED}`],
  press: ["Press a key, such as Enter, or keys together: press Control+a", `${TARGET}\n\n${KEYED}`],
  hover: ["Move the mouse over a control", TARGET],
  scroll: ["Scroll by so many pixels, or up: scroll -400"],
  back: ["Go back"],
  forward: ["Go forward"],
  reload: ["Load the page again"],
  eval: ["Run JavaScript on the page and print its value: eval document.title"],
  act: ["Take any one step, as JSON", KEYED],
  screenshot: ["Save a picture and print its path"],
  pdf: ["Save the page as a PDF"],
  downloads: ["List what was downloaded"],
  download: [
    "Save one download",
    "It goes to a new private folder under its own name, or to --out: a folder, or a new file. No file is overwritten.",
  ],
  upload: ["Send a file to the session, for an upload step of act"],
  tabs: ["List, open, switch to or close tabs"],
  dialog: [
    "Say how the next alert, confirm or prompt is answered",
    "They are dismissed otherwise. accept is for the next one only, unless --persist.",
  ],
  dialogs: ["List those that were answered"],
  watch: ["Print what changed on the page since a cursor"],
  "save-profile": [
    "Save the login of this session, for the next one opened with the same --profile",
    `Saved logins are encrypted, on this machine in ~/.belljar/profiles or by the server. On this machine their key lies
beside them unless BELLJAR_PROFILE_KEY names one: that protects a copied login, not a stolen laptop.`,
  ],
  handoff: ["Pause the session", PAUSE],
  resume: ["Take a paused session back, and print the page"],
  stop: ["Pause it now, whoever is at work in it", PAUSE],
  do: ["Have your model pick one step for an instruction, and take it", MODEL],
  observe: ["Have it list steps that would fit, and take none", MODEL],
  extract: ["Have it read data from the page that matches a JSON schema", MODEL],
  task: ["Have it work towards a goal, step by step", MODEL],
  replay: ["Repeat the steps of a do transcript, without a model"],
  recording: ["Record a video of the session"],
  trace: ["Record a signed trace, which belljar trace can replay without a model"],
  "export-api": ["Save the JSON API that the page was seen to use"],
  status: ["Show the session: its tabs, secrets and how long it lasts"],
  capabilities: ["Show what works in this session, and why the rest does not"],
  effect: ["Show what became of a step with --key"],
  settle: ["Say yourself what became of one"],
  ls: ["List sessions"],
  close: ["End the session"],
};
const NAMES = Object.keys(COMMANDS);

export const BROWSE_HELP = [
  "belljar browse <command> [options]",
  "",
  "  belljar browse open https://news.ycombinator.com",
  "  belljar browse snapshot",
  "  belljar browse click --name More",
  "  belljar browse close",
  "",
  "Commands:",
  ...Object.entries(COMMANDS).map(([name, [about]]) => `  ${name.padEnd(13)}${about}`),
  "",
  "For the options of one: belljar browse <command> --help. All take --json, and --session <name> to have several.",
  "Exit codes: 0 done, 1 failed or refused, 2 there is no session or it is over, 3 the server refused, 4 nobody can say",
  "whether it was done: no answer came, or a step with --key did not show what it was to show.",
  "Any other step that was sent is 0, also when nothing shows that it worked, or when a question it raised was answered",
  "no. Its effect tells them apart: effect=confirmed is one that worked. With --json it is .receipt.effect.",
  "Guide for agents: belljar skill",
].join("\n");

export const unknownCommand = (verb: string) =>
  `belljar browse has no command "${verb}". It has ${NAMES.join(", ")}`;

export function helpOfVerb(verb: string, usage: string, options: Options): string {
  const [about = "", more] = COMMANDS[verb] ?? [];
  return helpOf({ usage: `browse ${usage}`, summary: more ? `${about}.\n\n${more}` : `${about}.`, options });
}
