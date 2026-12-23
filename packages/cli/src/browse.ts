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
import { RemoteHttpError } from "@belljar/sdk";
import { RemoteServer } from "@belljar/sdk/internal";
import { FILE_VERBS } from "./browse-files.ts";
import { BROWSE_HELP, helpOfVerb, unknownCommand } from "./browse-help.ts";
import { MODEL_VERBS } from "./browse-model.ts";
import { OPEN_OPTIONS, openSession } from "./browse-open.ts";
import {
  assertArrived,
  closeSession,
  IN_BROWSE,
  lostWithServer,
  OpenSession,
  refusalOf,
  type SessionVerb,
  savedSession,
  stillLoading,
} from "./browse-session.ts";
import {
  type Answer,
  badRequest,
  CliError,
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

const DURABLE_OPTIONS = {
  ...HUMANIZE_OPTIONS,
  key: option("<key>", "Take the step at most once under this key"),
  run: option("<run>", "What the key belongs to (default: default)"),
  "expect-text": option("<text>", "It worked if the page then has this text"),
  "expect-url": option("<part>", "It worked if the address then has this in it"),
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

const AIM_OPTIONS = {
  name: option("<name>", "The control with this in its name"),
  role: option("<role>", "And of this kind: button, link, textbox, checkbox, ..."),
  exact: flag("--name is the whole name"),
};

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
      const typed = step.op === "fill" ? step.value : step.op === "type" && step.text;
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

const TYPED_OPTIONS = {
  stdin: flag("Read what is typed from stdin, so that no process list shows it"),
  secret: option("<name>", "Type a secret of browse open --secrets-file"),
};
/** What is typed: as it was given, from stdin, or a secret that only the browser knows. */
function typed<const Field extends string>(field: Field, given: string | undefined, flags: Flags) {
  const [isPiped, secret] = [flags.on("stdin"), flags.text("secret")];
  if ([isPiped, secret, given].filter((one) => one !== undefined && one !== false).length !== 1)
    throw badRequest("Pass a value, --stdin or --secret <name>");
  if (secret) return { secret };
  const text = given ?? readFileSync(0, "utf8").replace(/\r?\n$/, "");
  return { [field]: text } as Record<Field, string>;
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
    {
      button: option("<left|right|middle>", "right opens the menu of the page"),
      count: option("<n>", "2 is a double click"),
      modifiers: option(
        "<keys>",
        "Held down: Shift, Alt, Control, Meta or ControlOrMeta, with commas between",
      ),
      ...DURABLE_OPTIONS,
    },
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
    {
      "to-name": option("<name>", "Onto the control with this in its name"),
      "to-role": option("<role>", "And of this kind"),
      ...DURABLE_OPTIONS,
    },
  ),
  hover: aiming("hover", "", [0, 0], (target) => ({ op: "hover", target }), HUMANIZE_OPTIONS),
  fill: aiming(
    "fill",
    " [<value> | --stdin | --secret NAME]",
    [0, 1],
    (target, [value], flags) => ({ op: "fill", target, ...typed("value", value, flags) }),
    { ...TYPED_OPTIONS, ...DURABLE_OPTIONS },
  ),
  type: aiming(
    "type",
    " [<text> | --stdin | --secret NAME]",
    [0, 1],
    (target, [text], flags) => ({ op: "type", target, ...typed("text", text, flags) }),
    { ...TYPED_OPTIONS, ...DURABLE_OPTIONS },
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
  text: taking(
    "text [<selector>] [--all]",
    [0, 1],
    ([selector], flags) => ({ op: "extract", selector, all: flags.on("all") || undefined }),
    { all: flag("Of every match, as a JSON list") },
  ),
  eval: taking("eval '<javascript>'", [1, 1], ([fn = ""]) => ({ op: "eval", fn }), {}),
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
    fieldsOf(op).map(([name, { type, description }]) => [
      flagOf(name),
      type === "boolean" ? flag(description) : option(type === "string" ? "<text>" : "<n>", description),
    ]),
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
      const { finalUrl, status, navMs, isLoading } = nav;
      return {
        payload: { url: finalUrl, status, navMs, isLoading },
        text: `Navigated to ${finalUrl} (status=${status ?? "n/a"})${stillLoading(nav)}`,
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
    options: {
      text: option("<text>", "accept: what to answer a prompt"),
      persist: flag("accept: all later ones, too"),
    },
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
  "save-profile": {
    usage: "save-profile",
    async run(session) {
      const { name, state } = session;
      if (!state.profile)
        throw badRequest(
          `Session "${name}" has no profile to save. Open one with: belljar browse open <url> --profile <name>`,
        );
      const body = { profileId: state.profile };
      const saved = await session
        .post<Contracts.EncryptedProfileMetadata>("/profile/save", body)
        .catch((error: unknown) => {
          throw error instanceof RemoteHttpError ? refusalOf(error) : error;
        });
      const { profileId, version, allowedOrigins } = saved;
      return {
        payload: { profile: { name: profileId, version, allowedOrigins } },
        text: `Saved the login of ${allowedOrigins.join(", ")} as "${profileId}". Next time: belljar browse open <url> --profile ${profileId}`,
      };
    },
  },
  handoff: {
    usage: "handoff [--reason manual|auth_required|interactive_challenge|security_block]",
    options: { reason: option("<reason>", "Why, for whoever looks at it") },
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
    options: { reviewed: flag("You have looked at what was done to the page meanwhile") },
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
      const secrets = session.state.hasSecrets
        ? (await session.request<Contracts.ListLeaseSecretsReply>("/secrets")).secrets
        : [];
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
        secrets: secrets.map(({ name, allowedOrigins, type }) => ({ name, allowedOrigins, type })),
        capabilities: summarizeSessionCapabilities(capabilitiesOf(session.state)),
      };
      const paused = "PAUSED, take it back with: belljar browse resume";
      const text = [
        `Session "${session.name}" at ${tabs.find(({ active }) => active)?.url}`,
        `expiresIn=${Math.round(expiresInMs / 1000)}s tabs=${tabs.length} readOnly=${readOnly}`,
        secrets.length ? `secrets=${secrets.map(({ name }) => name).join(",")}` : "",
        handoffState === "paused_for_human" ? paused : "",
      ];
      return { payload, text: text.filter(Boolean).join(" ") };
    },
  },
  capabilities: {
    usage: "capabilities",
    async run({ state }) {
      const capabilities = capabilitiesOf(state);
      const lines = SESSION_FEATURES.map((name) => {
        const feature = capabilities.features[name];
        return name.padEnd(20) + (feature.supported ? "yes" : `no (${feature.reason})`);
      });
      const text = [`${"readOnly".padEnd(20)}${state.readOnly}`, ...lines].join("\n");
      return { payload: { capabilities }, text };
    },
  },
};

const capabilitiesOf = ({ readOnly, hasSecrets }: OpenSession["state"]) =>
  describeSessionCapabilities({
    surface: "cli",
    transport: "remote",
    role: "owner",
    capability: "full",
    readOnly,
    secretTripwire: hasSecrets,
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

/** Nothing was left to close, which is what was wanted. */
const overWith = ({ code, message }: CliError): Answer => ({
  payload: { alreadyEnded: true, code },
  text: message,
});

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
        if (saved.read(name).isLost) {
          saved.forget(name);
          return overWith(lostWithServer(name));
        }
        const ended = await closeSession(saved, name, savedSession(name, saved), flags);
        return ended instanceof CliError
          ? overWith(ended)
          : { payload: { retirement: ended }, text: `Closed session "${name}"` };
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
    options: { run: DURABLE_OPTIONS.run },
    run: ([key], flags) => effect(flags, key ? `/${encodeURIComponent(key)}` : ""),
  },
  settle: {
    usage: "settle <key> --applied|--not-applied --proof TEXT [--run R]",
    takes: [1, 1],
    options: {
      run: DURABLE_OPTIONS.run,
      applied: flag("It was done"),
      "not-applied": flag("It was not"),
      proof: option("<text>", "How you know"),
    },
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

const COMMON_OPTIONS = {
  session: option("<name>", "Which one, if there are several (default: default)"),
  ...SERVER_OPTIONS,
  json: flag("Print all there is to know, as JSON"),
};

export function runBrowse([verb = "--help", ...argv]: readonly string[]): Promise<number> {
  const other = Object.hasOwn(OTHER_VERBS, verb) ? OTHER_VERBS[verb] : undefined;
  const onSession = Object.hasOwn(SESSION_VERBS, verb) ? SESSION_VERBS[verb] : undefined;
  const { usage = verb, takes, options } = other ?? onSession ?? { takes: [0, 99] as const };
  const command = {
    usage: `browse ${usage}`,
    summary: "",
    takes,
    options: { ...options, ...COMMON_OPTIONS },
    async run(args: readonly string[], flags: Flags): Promise<Answer> {
      const name = flags.text("session") ?? "default";
      const saved = new SavedSessions(runtimeDir());
      const { payload, text } = other
        ? await other.run(args, flags, name, saved)
        : await saved.alone(name, async () => {
            if (!onSession) throw badRequest(unknownCommand(verb));
            return onSession.run(await OpenSession.find(name, saved, flags), args, flags);
          });
      return { payload: { ok: true, session: name, ...(payload as object) }, text };
    },
  };
  const given = verb === "scroll" ? numbersLast(argv) : argv;
  const isHelp = /^(?:-h|--help|help)$/.test(verb);
  const help = other || onSession ? helpOfVerb(verb, usage, command.options) : BROWSE_HELP;
  return runCommand(command, isHelp ? ["--help"] : given, help);
}
