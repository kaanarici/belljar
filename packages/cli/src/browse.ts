// SPDX-License-Identifier: Apache-2.0
// `belljar browse`: one session across commands. Each command does one thing to it and ends.
import { readFileSync } from "node:fs";
import type * as Contracts from "@belljar/contracts";
import {
  type Check,
  decode,
  describeSessionCapabilities,
  hasFailed,
  PAGE_OPS,
  type PageOp,
  type PageOpField,
  SESSION_FEATURES,
  snapshotInput,
  summarizeSessionCapabilities,
  watchInput,
} from "@belljar/contracts";
import { RemoteHttpError, RemoteServer } from "@belljar/sdk";
import { FILE_VERBS } from "./browse-files.ts";
import { MODEL_VERBS } from "./browse-model.ts";
import { OPEN_OPTIONS, openSession } from "./browse-open.ts";
import {
  assertArrived,
  closeSession,
  IN_BROWSE,
  OpenSession,
  refusalOf,
  type SessionVerb,
  savedSession,
} from "./browse-session.ts";
import {
  type Answer,
  badRequest,
  type Flags,
  flag,
  type Options,
  option,
  refusal,
  runCommand,
} from "./command.ts";
import { runtimeDir, SERVER_OPTIONS, serverFor } from "./local-daemon.ts";
import { HUMANIZE_OPTIONS, humanizeFrom } from "./looks.ts";
import { SavedSessions } from "./saved-sessions.ts";

const HELP = [
  "belljar browse <subcommand> [options]",
  "",
  "Subcommands:",
  "  open <url> [--allow <o>...] [--ttl-ms MS] [--replace] [--read-only] [--stealth] [--persona P] [--geo G] [--humanize|--no-humanize] [--no-pdf-viewer]",
  "      [--workspace ID]               Stage a persistent workspace's files where upload steps can read them",
  "      [--extension-id ID]...         Load an uploaded confined MV3 extension (repeatable, max 8; see belljar extension)",
  "  goto <url>                         Navigate the open session (a page gets 30 s to load)",
  "  snapshot [--diff] [--search TEXT] [--query TEXT] [--interactive] [--max-nodes N] [--max-text-length N] [--read-only]",
  "                                     Show the page as text with @eN refs (--diff: only what changed)",
  "      Reads 500 nodes and says what it left out; --search, --query and --max-nodes read up to 10000",
  "  watch [--after N] [--limit N] [--wait-ms MS] [--query TEXT] [--interactive]     Read changed events from cursor",
  "  click <target>                     Click a control. A target is --name N [--role R] [--exact], such as",
  "                                     --name Send --role button, or an @eN ref, or a CSS selector, or a point 120,80",
  "    [--button right|middle] [--count 2] [--modifiers Shift,ControlOrMeta]",
  "  drag <target> <to>                 Drag one thing onto another; <to> can be --to-name N [--to-role R]",
  "  hover <target>                     Hover a target",
  "  fill <target> [<value> | --stdin]  Fill an input (value is never echoed): fill --name Email ada@example.com",
  "  type <target> [<text> | --stdin]   Type into a target key by key",
  "  select <target> <value>...         Choose a <select> option, or several where it takes them",
  "  press <key> [<target>]             Press a key such as Enter, or several together such as Control+a",
  "  scroll <deltaY>                    Scroll by px (use -- before negatives: scroll -- -400)",
  "  back | forward | reload            History navigation, or load the page again",
  "  act '<json-step>'                  Run one raw step. extract and eval print their value:",
  '                                     \'{"op":"extract","selector":"h1"}\'  \'{"op":"eval","fn":"() => document.title"}\'',
  '  do "<instruction>"                 Natural-language act: your model picks one step, Belljar runs it',
  '  observe "<instruction>"            Typed candidate steps for an instruction (runs nothing)',
  '  extract "<instruction>" --schema F Data that strictly matches the JSON schema in file F',
  "  replay <transcript.jsonl>          Rerun recorded do steps with no model calls",
  '  task "<goal>" [--schema F] [--max-steps N] [--cache F] [--on-drift fail|replan] [--judge]  Run bounded agent task',
  "    Model flags: --model-url URL --model NAME (or BELLJAR_MODEL_URL, BELLJAR_MODEL, BELLJAR_MODEL_API_KEY_FILE, BELLJAR_MODEL_TIMEOUT_MS);",
  "    --transcript F appends each model request, reply and receipt as JSON lines. No model is ever implied.",
  "    Budget & secret flags: --max-tokens N, --max-cost-usd X (do/observe/extract); --allow-secret NAME (do/replay, bound to current origin).",
  "  screenshot [--out <path>]          Save a PNG (default: a temp file) and print its path",
  "  pdf [--out <path>] [--landscape] [--background]  Print the page to PDF; prints path, pages and sha256",
  "  downloads                          List downloaded files with bytes and sha256",
  "  download <filename> [--out <path>] Save one download under its own name (to a temp folder, --out folder or file); never overwrites",
  "  upload <localPath> [--name <file>] Stream a file (up to 100 MiB) to the lease; prints its remote path",
  "  tabs [list | new [url] | switch <targetId> | close <targetId>]",
  "  recording start [--max-frames N] | stop | status   Screencast recording of every tab the session shows",
  "  recording export [--tab <targetId>] [--out <path>]  H.264 MP4 of one tab or the session (after stop)",
  "  trace start [--id <id>] [--credentialed-gets] | stop [--out <path>] | status | list | download <id> [--out <path>]",
  "  dialog accept|dismiss [--text T] [--persist]  Answer future dialogs: accept is one-shot unless --persist",
  "  dialogs                            List JS dialogs answered so far",
  "  handoff [--reason manual|auth_required|interactive_challenge|security_block]",
  "  resume [--reviewed]                Take control back; returns a fresh snapshot (--reviewed after unexplained writes)",
  "  stop                               Stop every writer now, even while handed off",
  "  export-api --out <path>            Write observed JSON endpoints as an API spec",
  "  status                             Lease, handoff state, tab count and unsupported features",
  "  capabilities                       Which session features work here, and why others do not",
  "  close                              Retire the lease",
  "  ls                                 List saved sessions in the runtime dir",
  "",
  "--read-only on open: only GET/HEAD/OPTIONS leave the browser; writes and WebSockets are refused.",
  "Stealth flags on open: --stealth, --persona <preset>, --geo <code>, --seed <v>, --locale <tag>, --timezone <tz>, --color-scheme <light|dark>, --humanize, --no-humanize, --humanize-speed <n>, --humanize-seed <n>",
  "Input override flags on click/drag/hover/fill/type/press/scroll/act: --humanize, --no-humanize, --humanize-speed <n>, --humanize-seed <n>",
  "Durable flags on click/drag/fill/type/press/select/act: --key K [--run R] --expect-text T|--expect-url U",
  "  (prepared on disk before input; a lost reply exits 4 and the same key never sends twice)",
  "  effect [<key>] [--run R]           Read the durable record of a keyed action",
  "  settle <key> --applied|--not-applied --proof TEXT [--run R]  Close a held keyed action",
  "Common options: --session NAME (default: default), --endpoint URL, --api-key-file <path>, --json",
].join("\n");

const DURABLE_OPTIONS = {
  ...HUMANIZE_OPTIONS,
  key: option(),
  run: option(),
  "expect-text": option(),
  "expect-url": option(),
};

/** `--key` has the daemon write an action down before it takes it, with what will prove that it worked. */
function durableFrom(flags: Flags) {
  const key = flags.text("key");
  const expect = { textContains: flags.text("expect-text"), urlContains: flags.text("expect-url") };
  const hasProof = Boolean(expect.textContains || expect.urlContains);
  if (!key && hasProof) throw badRequest("--expect-text/--expect-url need --key");
  if (key && !hasProof) throw badRequest("--key needs --expect-text or --expect-url (destination evidence)");
  return key ? { expect, durable: { key, run: flags.text("run") ?? "default" } } : {};
}

/** So that no dialog is answered unnoticed. */
const dialogLines = (dialogs: readonly Contracts.JavaScriptDialogEvent[] = []) =>
  dialogs.map(
    ({ type, message, handledAction }) => `Dialog ${type} ${JSON.stringify(message)} ${handledAction}`,
  );

const AIM_OPTIONS = { name: option(), role: option(), exact: flag() };

/** What a step aims at: a control by `--name` and `--role`, or else the first argument. */
function aimed(
  args: readonly string[],
  flags: Flags,
): [target: Contracts.ActionTarget | undefined, ...rest: string[]] {
  const [name, role, exact] = [flags.text("name"), flags.text("role"), flags.on("exact") || undefined];
  if (name || role) return [{ role, name, exact }, ...args];
  if (exact) throw badRequest("--exact needs --name");
  const [target, ...rest] = args;
  return [target && pointOr(target), ...rest];
}
/** `120,80` is a point: no CSS selector looks like that. */
function pointOr(target: string): Contracts.ActionTarget {
  const [, x, y] = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(target) ?? [];
  return x && y ? { x: Number(x), y: Number(y) } : target;
}

/** A command that takes one step on the page. */
const taking = (
  usage: string,
  takes: readonly [number, number],
  plan: (args: readonly string[], flags: Flags) => Contracts.ActionStep,
  options: Options = DURABLE_OPTIONS,
): SessionVerb => ({
  usage,
  takes,
  options,
  async run(session, args, flags) {
    const step = plan(args, flags);
    const { expect, durable } = durableFrom(flags);
    const receipt = await session.act(step, { expect, humanize: humanizeFrom(flags) }, durable);
    const { op, effect, outcome, evidence, error, url, value, openedTab } = receipt;
    const isTyped = op === "fill" || op === "type";
    const tell = (text: string) => [text, ...dialogLines(receipt.dialogs)].join("\n");
    if (hasFailed(receipt)) {
      // A page can make what was typed its own, and then nobody knows it by sight.
      const why = (effect === "refused" || !isTyped) && error;
      const typed = (step.op === "fill" && step.value) || (step.op === "type" && step.text);
      const shown = why && typed ? why.replaceAll(typed, "[what was typed]") : why;
      const detail = tell(shown || `${op} failed (${effect})`);
      const reason = evidence.reason ?? outcome;
      const target = "target" in step ? step.target : undefined;
      throw refusal({ reason, detail, target, url: "url" in step ? step.url : url }, IN_BROWSE);
    }
    if (op === "extract" || op === "eval")
      return {
        payload: { receipt },
        text: tell(typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2)),
      };
    // A page may put what was typed into its address.
    const where = isTyped ? "" : `, url=${url}`;
    const tab = openedTab
      ? `\nOpened a tab: ${openedTab.url} (belljar browse tabs switch ${openedTab.targetId})`
      : "";
    const doubt =
      outcome === "action_unknown_after_dispatch"
        ? "\nNobody can say whether it worked: look at the page before you do it again"
        : "";
    const { hit } = evidence;
    const done = [
      DONE[op] ?? `Ran ${op}`,
      op === "press" ? step.op === "press" && step.key : receipt.target,
      hit && `on ${hit}`,
    ]
      .filter(Boolean)
      .join(" ");
    return { payload: { receipt }, text: tell(`${done} (effect=${effect}${where})${tab}${doubt}`) };
  },
});
const DONE: Partial<Record<Contracts.ActionStep["op"], string>> = {
  click: "Clicked",
  drag: "Dragged",
  reload: "Reloaded",
  hover: "Hovered",
  fill: "Filled",
  type: "Typed into",
  select: "Selected in",
  press: "Pressed",
  scroll: "Scrolled",
  back: "Went back",
  forward: "Went forward",
};

/** What is typed, from the command line or, so that no process list shows it, from stdin. */
function typed(given: string | undefined, flags: Flags): string {
  const isPiped = flags.on("stdin");
  if (isPiped === (given !== undefined)) throw badRequest("Pass either a value or --stdin");
  return given ?? readFileSync(0, "utf8").replace(/\r?\n$/, "");
}
const MAX_CHOICES = 100;
const AIMED = "<target> | --name N [--role R]";
/** A step that aims at something and takes from `min` to `max` arguments more. */
const aiming = (
  verb: string,
  more: string,
  [min, max]: readonly [min: number, max: number],
  plan: (target: Contracts.ActionTarget, rest: readonly string[], flags: Flags) => Contracts.ActionStep,
  options: Options = {},
) => {
  const usage = `${verb} (${AIMED})${more}`;
  return taking(
    usage,
    [min, max + 1],
    (args, flags) => {
      const [target, ...rest] = aimed(args, flags);
      if (target && rest.length >= min && rest.length <= max) return plan(target, rest, flags);
      throw badRequest(`Usage: belljar browse ${usage}`);
    },
    { ...AIM_OPTIONS, ...options },
  );
};

const STEP_VERBS: Readonly<Record<string, SessionVerb>> = {
  click: aiming(
    "click",
    " [--button B] [--count N] [--modifiers M,...]",
    [0, 0],
    (target, _, flags) => ({
      op: "click",
      target,
      button: flags.text("button") as "right" | undefined,
      count: flags.whole("count", 1),
      modifiers: flags.text("modifiers")?.split(",") as Contracts.KeyModifier[] | undefined,
    }),
    { button: option(), count: option(), modifiers: option(), ...DURABLE_OPTIONS },
  ),
  drag: aiming(
    "drag",
    " (<to> | --to-name N [--to-role R])",
    [0, 1],
    (target, [given], flags) => {
      const [name, role] = [flags.text("to-name"), flags.text("to-role")];
      const isNamed = Boolean(name || role);
      if (isNamed === (given !== undefined)) throw badRequest("Say where to: <to>, or --to-name");
      return { op: "drag", target, to: isNamed ? { name, role } : pointOr(given ?? "") };
    },
    { "to-name": option(), "to-role": option(), ...DURABLE_OPTIONS },
  ),
  hover: aiming("hover", "", [0, 0], (target) => ({ op: "hover", target }), HUMANIZE_OPTIONS),
  fill: aiming(
    "fill",
    " [<value> | --stdin]",
    [0, 1],
    (target, [value], flags) => ({ op: "fill", target, value: typed(value, flags) }),
    { stdin: flag(), ...DURABLE_OPTIONS },
  ),
  type: aiming(
    "type",
    " [<text> | --stdin]",
    [0, 1],
    (target, [text], flags) => ({ op: "type", target, text: typed(text, flags) }),
    { stdin: flag(), ...DURABLE_OPTIONS },
  ),
  select: aiming(
    "select",
    " <value>...",
    [1, MAX_CHOICES],
    (target, [value = "", ...more]) => ({
      op: "select",
      target,
      value: more.length ? [value, ...more] : value,
    }),
    DURABLE_OPTIONS,
  ),
  press: taking(
    "press <key> [<target> | --name N [--role R]]",
    [1, 2],
    ([key = "", ...args], flags) => {
      const [target, extra] = aimed(args, flags);
      if (extra !== undefined) throw badRequest("Pass either a target or --name");
      return { op: "press", key, target };
    },
    { ...AIM_OPTIONS, ...DURABLE_OPTIONS },
  ),
  scroll: taking(
    "scroll <deltaY>",
    [1, 1],
    ([by]) => {
      const deltaY = Number(by);
      if (!Number.isFinite(deltaY)) throw badRequest("Usage: belljar browse scroll <deltaY>");
      return { op: "scroll", deltaY };
    },
    HUMANIZE_OPTIONS,
  ),
  back: taking("back", [0, 0], () => ({ op: "back" }), {}),
  reload: taking("reload", [0, 0], () => ({ op: "reload" }), {}),
  forward: taking("forward", [0, 0], () => ({ op: "forward" }), {}),
  act: taking("act '<json-step>'", [1, 1], ([json = ""]) => {
    try {
      return JSON.parse(json);
    } catch {
      throw badRequest("act expects one JSON ActionStep object");
    }
  }),
};

/** The flags of a page read come from its table of fields: `maxNodes` is `--max-nodes`. */
const flagOf = (field: string) => field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const fieldsOf = (op: PageOp) => Object.entries<PageOpField>(PAGE_OPS[op].fields);
const reading = <T>(
  op: PageOp,
  check: Check<T>,
  read: (session: OpenSession, args: T) => Promise<Answer>,
) => ({
  usage: `${op} [options]`,
  options: Object.fromEntries(
    fieldsOf(op).map(([name, { type }]) => [flagOf(name), type === "boolean" ? flag() : option()]),
  ),
  run(session: OpenSession, _args: readonly string[], flags: Flags) {
    const given = fieldsOf(op).map(([name, { type, min }]) => {
      const flag = flagOf(name);
      if (type === "integer") return [name, flags.whole(flag, min)];
      return [name, type === "boolean" ? flags.on(flag) || undefined : flags.text(flag)];
    });
    const args = decode(check, Object.fromEntries(given));
    if (!args.ok) throw badRequest(args.reason);
    return read(session, args.value);
  },
});

const PAGE_VERBS: Readonly<Record<string, SessionVerb>> = {
  goto: {
    usage: "goto <url>",
    takes: [1, 1],
    async run(session, [url = ""]) {
      const { value: nav } = await session.call(
        "goto",
        { url, options: { waitUntil: "load" } },
        { isChange: true },
      );
      assertArrived(url, nav);
      const { finalUrl, status, navMs } = nav;
      return {
        payload: { url: finalUrl, status, navMs },
        text: `Navigated to ${finalUrl} (status=${status ?? "n/a"})`,
      };
    },
  },
  snapshot: reading(
    "snapshot",
    snapshotInput,
    async (session, { diffOnly = false, diff = diffOnly, ...args }) => {
      const { value: snapshot } = await session.call("snapshot", { ...args, diff });
      return { payload: { snapshot }, text: snapshot.tree };
    },
  ),
  watch: reading("watch", watchInput, async (session, args) => {
    const { value: watch } = await session.call("watch", args);
    const { cursor, events, reset, resetReason = "cursor_reset" } = watch;
    const wasReset = reset ? ` (reset: ${resetReason})` : "";
    const lines = events.map((event) =>
      event.kind === "initial"
        ? `[#${event.seq} initial${wasReset} ${event.url}]\n${event.tree}`
        : `[#${event.seq} diff ${event.url}]\n${event.diff}`,
    );
    return { payload: { watch }, text: lines.join("\n") || `cursor=${cursor}${wasReset} (no changes)` };
  }),
  tabs: {
    usage: "tabs [list | new [url] | switch <targetId> | close <targetId>]",
    takes: [0, 2],
    async run(session, [action = "list", which]) {
      const isChange = { isChange: true };
      if (action === "new") await session.call("tabOpen", { url: which }, isChange);
      else if (action === "switch" && which) await session.call("tabSwitch", { targetId: which }, isChange);
      else if (action === "close" && which) await session.call("tabClose", { targetId: which }, isChange);
      else if (action !== "list") throw badRequest(`Usage: belljar browse ${this.usage}`);
      const { value: tabs } = await session.call("tabList", {});
      const lines = tabs.map((tab) => `${tab.active ? "*" : " "} ${tab.targetId}  ${tab.url}  ${tab.title}`);
      return { payload: { tabs }, text: lines.join("\n") };
    },
  },
  dialog: {
    usage: "dialog accept|dismiss [--text <promptText>] [--persist]",
    takes: [1, 1],
    options: { text: option(), persist: flag() },
    async run(session, [action], flags) {
      const [promptText, isKept] = [flags.text("text"), flags.on("persist")];
      if (action !== "accept" && action !== "dismiss")
        throw badRequest(`Usage: belljar browse ${this.usage}`);
      if (action === "dismiss" && (promptText !== undefined || isKept))
        throw badRequest("--text and --persist only apply to dialog accept");
      // Only the next one, so that a later surprise is dismissed.
      const accepting = { accept: true, promptText, once: isKept ? undefined : true };
      const policy = action === "dismiss" ? action : accepting;
      await session.call("setDialogPolicy", { policy }, { isChange: true });
      const accepted = isKept
        ? "Later dialogs will be accepted"
        : "The next dialog will be accepted, later ones dismissed";
      const scope = action === "dismiss" ? "Later dialogs will be dismissed" : accepted;
      const answer = promptText === undefined ? "" : ` (prompt text ${JSON.stringify(promptText)})`;
      return { payload: { policy }, text: scope + answer };
    },
  },
  dialogs: {
    usage: "dialogs",
    async run(session) {
      const { value: dialogs } = await session.call("dialogs", {});
      return { payload: { dialogs }, text: dialogLines(dialogs).join("\n") || "No dialogs" };
    },
  },
  handoff: {
    usage: "handoff [--reason manual|auth_required|interactive_challenge|security_block]",
    options: { reason: option() },
    async run(session, _args, flags) {
      const reason = flags.oneOf("reason", [
        "manual",
        "auth_required",
        "interactive_challenge",
        "security_block",
      ]);
      const { value } = await session.call("handoffPause", { reason }, { isChange: true });
      return {
        payload: { state: value.state },
        text: `Automation paused. Run belljar browse resume --session ${session.name} to continue.`,
      };
    },
  },
  resume: {
    usage: "resume [--reviewed]",
    options: { reviewed: flag() },
    async run(session, _args, flags) {
      const { value, meta } = await session.call(
        "handoffResume",
        { reviewed: flags.on("reviewed") || undefined },
        { isChange: true },
      );
      const { turn, interval, snapshot } = value;
      const held = interval
        ? ` (${interval.writer} made ${interval.writes} write(s): ${interval.outcome})`
        : "";
      return {
        payload: { state: meta.handoffState, turn, interval, snapshot },
        text: `Automation resumed at turn ${turn}${held}. Fresh snapshot ${snapshot?.snapshotId ?? "?"}:\n${snapshot?.tree ?? ""}`,
      };
    },
  },
  stop: {
    usage: "stop",
    async run(session) {
      const { state, turn } = (await session.call("handoffStop", {}, { isChange: true })).value;
      return {
        payload: { state, turn },
        text: `Every writer stopped. Run belljar browse resume --session ${session.name} to continue.`,
      };
    },
  },
  status: {
    usage: "status",
    async run(session) {
      const { value: tabs, meta } = await session.call("tabList", {});
      const { leaseId, generation, deadlineMs, readOnly } = session.state;
      const { handoffState, turn, writer } = meta;
      const expiresInMs = Math.max(0, deadlineMs - Date.now());
      const payload = {
        leaseId,
        generation,
        endpoint: session.server.origin,
        expiresInMs,
        handoffState,
        turn,
        writer,
        tabs: tabs.length,
        readOnly,
        capabilities: summarizeSessionCapabilities(capabilitiesOf(readOnly)),
      };
      const who = writer ? ` writer=${writer}` : "";
      const text = `Session "${session.name}" lease=${leaseId} gen=${generation} expiresIn=${Math.round(expiresInMs / 1000)}s handoff=${handoffState} turn=${turn ?? "?"}${who} tabs=${tabs.length} readOnly=${readOnly}`;
      return { payload, text };
    },
  },
  capabilities: {
    usage: "capabilities",
    async run({ state }) {
      const capabilities = capabilitiesOf(state.readOnly);
      const lines = SESSION_FEATURES.map((name) => {
        const feature = capabilities.features[name];
        return name.padEnd(20) + (feature.supported ? "yes" : `no (${feature.reason})`);
      });
      const text = [`${"readOnly".padEnd(20)}${state.readOnly}`, ...lines].join("\n");
      return { payload: { capabilities }, text };
    },
  },
};

const capabilitiesOf = (readOnly: boolean) =>
  describeSessionCapabilities({
    surface: "cli",
    transport: "remote",
    role: "owner",
    capability: "full",
    readOnly,
  });

/** One that needs no open session. */
interface OtherVerb extends Omit<SessionVerb, "run"> {
  run(args: readonly string[], flags: Flags, name: string, saved: SavedSessions): Promise<Answer>;
}

/** What the daemon wrote down about an action taken with `--key`. */
async function effect(flags: Flags, path: string, json?: object): Promise<Answer> {
  const server = new RemoteServer(await serverFor(flags));
  const run = encodeURIComponent(flags.text("run") ?? "default");
  try {
    const found = await server.json(`/v1/effects/${run}${path}`, json && { method: "POST", json });
    return { payload: { effect: found }, text: JSON.stringify(found, null, 2) };
  } catch (error) {
    throw error instanceof RemoteHttpError ? refusalOf(error) : error;
  }
}

const OTHER_VERBS: Readonly<Record<string, OtherVerb>> = {
  open: {
    usage: "open <url> [options]",
    takes: [1, 1],
    options: OPEN_OPTIONS,
    run: ([url = ""], flags, name, saved) => saved.alone(name, () => openSession(url, flags, name, saved)),
  },
  close: {
    usage: "close",
    run: (_args, flags, name, saved) =>
      saved.alone(name, async () => {
        const session = savedSession(name, saved);
        const retirement = await closeSession(saved, name, session, flags);
        return retirement
          ? { payload: { retirement }, text: `Closed session "${name}" (lease=${session.leaseId})` }
          : {
              payload: { alreadyEnded: true },
              text: `Session "${name}" was already retired or expired; cleared local cursor.`,
            };
      }),
  },
  ls: {
    usage: "ls",
    async run(_args, _flags, _name, saved) {
      const now = Date.now();
      const sessions = saved.list().map(({ name, session }) => {
        const expiresInMs = Math.max(0, (session?.deadlineMs ?? 0) - now) || undefined;
        return {
          session: name,
          state: session ? (expiresInMs ? "live" : "expired") : "pending",
          leaseId: session?.leaseId,
          endpoint: session?.endpoint,
          localDaemon: session?.isLocal,
          expiresInMs,
        };
      });
      const lines = sessions.map(({ session, state, leaseId, endpoint, expiresInMs }) => {
        const left = expiresInMs ? ` (${Math.round(expiresInMs / 1000)}s left)` : "";
        return [session, state + left, ...(leaseId ? [`lease=${leaseId}`, endpoint] : [])].join("\t");
      });
      const dir = runtimeDir();
      return {
        payload: { session: undefined, runtimeDir: dir, sessions },
        text: lines.join("\n") || `No saved sessions in ${dir}`,
      };
    },
  },
  effect: {
    usage: "effect [<key>] [--run R]",
    takes: [0, 1],
    options: { run: option() },
    run: ([key], flags) => effect(flags, key ? `/${encodeURIComponent(key)}` : ""),
  },
  settle: {
    usage: "settle <key> --applied|--not-applied --proof TEXT [--run R]",
    takes: [1, 1],
    options: { run: option(), applied: flag(), "not-applied": flag(), proof: option() },
    async run([key = ""], flags) {
      const [applied, proof] = [flags.on("applied"), flags.text("proof")];
      if (applied === flags.on("not-applied")) throw badRequest(`Usage: belljar browse ${this.usage}`);
      if (!proof) throw badRequest("settle needs --proof describing the destination check");
      return effect(flags, `/${encodeURIComponent(key)}/settle`, { applied, proof });
    },
  },
};

const SESSION_VERBS: Readonly<Record<string, SessionVerb>> = {
  ...PAGE_VERBS,
  ...STEP_VERBS,
  ...FILE_VERBS,
  ...MODEL_VERBS,
};

/** Bare negative numbers would be read as flags. */
function numbersLast(argv: readonly string[]): string[] {
  const isNumber = (arg: string) => /^-\d+(\.\d+)?$/.test(arg);
  if (argv.includes("--") || !argv.some(isNumber)) return [...argv];
  return [...argv.filter((arg) => !isNumber(arg)), "--", ...argv.filter(isNumber)];
}

export function runBrowse([verb = "--help", ...argv]: readonly string[]): Promise<number> {
  const other = Object.hasOwn(OTHER_VERBS, verb) ? OTHER_VERBS[verb] : undefined;
  const onSession = Object.hasOwn(SESSION_VERBS, verb) ? SESSION_VERBS[verb] : undefined;
  const { usage = verb, takes, options } = other ?? onSession ?? { takes: [0, 99] as const };
  const command = {
    usage: `browse ${usage}`,
    summary: "",
    takes,
    options: { session: option(), ...SERVER_OPTIONS, json: flag(), ...options },
    async run(args: readonly string[], flags: Flags): Promise<Answer> {
      const name = flags.text("session") ?? "default";
      const saved = new SavedSessions(runtimeDir());
      const { payload, text } = other
        ? await other.run(args, flags, name, saved)
        : await saved.alone(name, async () => {
            if (!onSession) throw badRequest(`Unknown browse subcommand: ${verb}\n\n${HELP}`);
            return onSession.run(await OpenSession.find(name, saved, flags), args, flags);
          });
      return { payload: { ok: true, session: name, ...(payload as object) }, text };
    },
  };
  const given = verb === "scroll" ? numbersLast(argv) : argv;
  return runCommand(command, /^(?:-h|--help)$/.test(verb) ? ["--help"] : given, HELP);
}
