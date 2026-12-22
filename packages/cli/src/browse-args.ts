import { readFileSync } from "node:fs";
import {
  decode,
  PAGE_OPS,
  type PageOp,
  type PageOpField,
  type SnapshotCatalogInput,
  snapshotInput,
  type WatchCatalogInput,
  watchInput,
} from "@belljar/contracts";
import {
  type CliOptionSpecMap,
  emitError,
  emitOutput,
  getTrimmedString,
  type ParsedCliArgs,
  parseCommandArgs,
} from "./args.ts";
import { listSessions } from "./browse-daemon.ts";
import { EXIT_ERROR, EXIT_OK, resolveRuntimeDir, sessionCursorPaths } from "./browse-state.ts";
import { HUMANIZE_ACTION_CLI_OPTIONS, STEALTH_SESSION_CLI_OPTIONS } from "./stealth-flags.ts";

export function browseUsage(): string {
  return [
    "belljar browse <subcommand> [options]",
    "",
    "Subcommands:",
    "  open <url> [--allow <o>...] [--ttl-ms MS] [--replace] [--read-only] [--stealth] [--persona P] [--geo G] [--humanize|--no-humanize] [--no-pdf-viewer]",
    "      [--workspace ID]               Stage a persistent workspace's files where upload steps can read them",
    "      [--extension-id ID]...         Load an uploaded confined MV3 extension (repeatable, max 8; see belljar extension)",
    "  goto <url>                         Navigate the open session",
    "  snapshot [--diff] [--query TEXT] [--interactive] [--max-nodes N] [--read-only]  Show bounded page tree",
    "  watch [--after N] [--limit N] [--wait-ms MS] [--query TEXT] [--interactive]     Read changed events from cursor",
    "  click <target>                     Click an @eN ref or CSS selector",
    "  hover <target>                     Hover a target",
    "  fill <target> [<value> | --stdin]  Fill an input (value is never echoed)",
    "  type <target> [<text> | --stdin]   Type into a target key by key",
    "  select <target> <value>            Choose a <select> option",
    "  press <key> [<target>]             Press a key such as Enter or Tab",
    "  scroll <deltaY>                    Scroll by px (use -- before negatives: scroll -- -400)",
    "  back | forward                     History navigation",
    '  act \'<json-step>\'                  Run one raw ActionStep, e.g. \'{"op":"click","target":"@e3"}\'',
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
    "  download <filename> [--out <path>] Save one download (on-disk or unique suggested name)",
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
    "Input override flags on click/hover/fill/type/press/scroll/act: --humanize, --no-humanize, --humanize-speed <n>, --humanize-seed <n>",
    "Durable flags on click/fill/type/press/select/act: --key K [--run R] --expect-text T|--expect-url U",
    "  (prepared on disk before input; a lost reply exits 4 and the same key never sends twice)",
    "  effect [<key>] [--run R]           Read the durable record of a keyed action",
    "  settle <key> --applied|--not-applied --proof TEXT [--run R]  Close a held keyed action",
    "Common options: --session NAME (default: default), --endpoint URL, --api-key-file <path>, --json",
  ].join("\n");
}

const stringFlag = { type: "string" } as const;
const booleanFlag = { type: "boolean" } as const;
export const command = (allowPositionals: boolean, options: CliOptionSpecMap = {}) => ({
  allowPositionals,
  options,
});
const positional = command(true);
export const action = command(true, HUMANIZE_ACTION_CLI_OPTIONS);
const DURABLE_ACTION_CLI_OPTIONS = {
  key: stringFlag,
  run: stringFlag,
  "expect-text": stringFlag,
  "expect-url": stringFlag,
};
const durable = command(true, { ...HUMANIZE_ACTION_CLI_OPTIONS, ...DURABLE_ACTION_CLI_OPTIONS });
const input = command(true, {
  stdin: booleanFlag,
  ...HUMANIZE_ACTION_CLI_OPTIONS,
  ...DURABLE_ACTION_CLI_OPTIONS,
});
const outputFile = command(false, { out: stringFlag });
const MODEL_CLI_OPTIONS = {
  "model-url": stringFlag,
  model: stringFlag,
  transcript: stringFlag,
  "max-tokens": stringFlag,
  "max-cost-usd": stringFlag,
};
const ALLOW_SECRET_CLI_OPTIONS = {
  "allow-secret": { ...stringFlag, multiple: true },
};

/** The flags of a page read come from its field table: `maxNodes` is `--max-nodes`. */
const pageFields = (op: PageOp): [name: string, flag: string, field: PageOpField][] =>
  Object.entries(PAGE_OPS[op].fields).map(([name, field]) => [
    name,
    name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
    field,
  ]);
const pageCommand = (op: PageOp) =>
  command(
    false,
    Object.fromEntries(
      pageFields(op).map(([, name, { type }]) => [name, type === "boolean" ? booleanFlag : stringFlag]),
    ),
  );
const typedFlags = (op: PageOp, values: ParsedCliArgs["values"]): Record<string, unknown> =>
  Object.fromEntries(
    pageFields(op).map(([name, flag, { type }]) => {
      const value = values[flag];
      return [name, type === "integer" && value !== undefined ? Number(value) : value];
    }),
  );
export const snapshotFlags = (values: ParsedCliArgs["values"]) =>
  decode<SnapshotCatalogInput>(snapshotInput, typedFlags("snapshot", values));
export const watchFlags = (values: ParsedCliArgs["values"]) =>
  decode<WatchCatalogInput>(watchInput, typedFlags("watch", values));

const BROWSE_SUBCOMMAND_SPECS = {
  open: command(true, {
    allow: { ...stringFlag, multiple: true },
    "ttl-ms": stringFlag,
    replace: booleanFlag,
    "read-only": booleanFlag,
    "no-pdf-viewer": booleanFlag,
    workspace: stringFlag,
    "extension-id": { ...stringFlag, multiple: true },
    ...STEALTH_SESSION_CLI_OPTIONS,
  }),
  snapshot: pageCommand("snapshot"),
  watch: pageCommand("watch"),
  goto: positional,
  click: durable,
  hover: action,
  fill: input,
  type: input,
  select: durable,
  press: durable,
  scroll: action,
  back: command(false),
  forward: command(false),
  act: durable,
  effect: command(true, { run: stringFlag }),
  settle: command(true, {
    run: stringFlag,
    applied: booleanFlag,
    "not-applied": booleanFlag,
    proof: stringFlag,
  }),
  do: command(true, { ...MODEL_CLI_OPTIONS, ...ALLOW_SECRET_CLI_OPTIONS }),
  observe: command(true, MODEL_CLI_OPTIONS),
  extract: command(true, { ...MODEL_CLI_OPTIONS, schema: stringFlag }),
  replay: command(true, ALLOW_SECRET_CLI_OPTIONS),
  task: command(true, {
    ...MODEL_CLI_OPTIONS,
    ...ALLOW_SECRET_CLI_OPTIONS,
    schema: stringFlag,
    "max-steps": stringFlag,
    cache: stringFlag,
    "on-drift": stringFlag,
    judge: booleanFlag,
  }),
  screenshot: outputFile,
  pdf: command(false, { out: stringFlag, landscape: booleanFlag, background: booleanFlag }),
  downloads: command(false),
  download: command(true, { out: stringFlag }),
  upload: command(true, { name: stringFlag }),
  tabs: positional,
  recording: command(true, { tab: stringFlag, out: stringFlag, "max-frames": stringFlag }),
  trace: command(true, { id: stringFlag, "credentialed-gets": booleanFlag, out: stringFlag }),
  dialog: command(true, { text: stringFlag, persist: booleanFlag }),
  dialogs: command(false),
  resume: command(false, { reviewed: booleanFlag }),
  stop: command(false),
  handoff: command(false, { reason: stringFlag }),
  "export-api": outputFile,
  status: command(false),
  capabilities: command(false),
  close: command(false),
  ls: command(false),
};

type BrowseSubcommand = keyof typeof BROWSE_SUBCOMMAND_SPECS;

export function parseBrowse(argv: readonly string[]) {
  const [sub, ...rest] = argv;
  const help = () => {
    console.log(browseUsage());
    return EXIT_OK;
  };
  if (!sub || sub === "-h" || sub === "--help") return help();
  const parseError = (message: string) =>
    emitError(rest.includes("--json"), "bad_request", `${message}\n\n${browseUsage()}`, EXIT_ERROR);
  if (!(sub in BROWSE_SUBCOMMAND_SPECS)) return parseError(`Unknown browse subcommand: ${sub}`);
  const spec = BROWSE_SUBCOMMAND_SPECS[sub as BrowseSubcommand];
  const parsed = parseCommandArgs(
    sub === "scroll" ? numbersAsPositionals(rest) : rest,
    {
      session: stringFlag,
      endpoint: stringFlag,
      "api-key-file": stringFlag,
      json: booleanFlag,
      ...spec.options,
    },
    spec.allowPositionals,
  );
  if (parsed.kind === "help") return help();
  if (parsed.kind === "error") return parseError(parsed.message);
  const { values, positionals: pos } = parsed;
  const jsonOnly = values.json === true;
  const sessionName = getTrimmedString(values.session) ?? "default";
  const fail = (code: string, message: string, exitCode: number = EXIT_ERROR) =>
    emitError(jsonOnly, code, message, exitCode);
  const badRequest = (message: string) => fail("bad_request", message);
  const success = (payload: object, plainText: string) => {
    emitOutput(jsonOnly, { ok: true, session: sessionName, ...payload }, plainText);
    return EXIT_OK;
  };
  const explicitEndpoint = getTrimmedString(values.endpoint);
  const runtimeDir = resolveRuntimeDir();
  const { lockPath } = sessionCursorPaths(runtimeDir, sessionName);

  if (sub === "ls") return listSessions(runtimeDir, jsonOnly);

  let apiKey: string | undefined;
  const apiKeyFile =
    getTrimmedString(values["api-key-file"]) ?? getTrimmedString(process.env.BELLJAR_API_KEY_FILE);
  if (apiKeyFile !== undefined) {
    try {
      apiKey = readFileSync(apiKeyFile, "utf8").trim();
    } catch (err) {
      return badRequest(`Cannot read --api-key-file: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!apiKey) return badRequest(`API key file ${apiKeyFile} is empty`);
  }
  const keyOpt = apiKey ? { apiKey } : {};
  return {
    sub,
    pos,
    values,
    runtimeDir,
    lockPath,
    sessionName,
    explicitEndpoint,
    keyOpt,
    fail,
    badRequest,
    success,
  };
}
export type BrowseRequest = Exclude<ReturnType<typeof parseBrowse>, number>;

/** parseArgs treats "-400" as a flag; move bare negative numbers after "--" so they stay positional. */
function numbersAsPositionals(argv: readonly string[]): string[] {
  if (argv.includes("--")) return [...argv];
  const numeric = argv.filter((a) => /^-\d+(\.\d+)?$/.test(a));
  return numeric.length === 0 ? [...argv] : [...argv.filter((a) => !numeric.includes(a)), "--", ...numeric];
}
