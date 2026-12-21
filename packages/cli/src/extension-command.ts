// SPDX-License-Identifier: Apache-2.0
// `belljar extension ls|upload|inspect|rm`: confined MV3 extensions that `browse open --extension-id <id>` loads.
import { readFileSync } from "node:fs";
import {
  type ExtensionRecord,
  ExtensionValidationError,
  RemoteExtensionsClient,
  RemoteHttpError,
  ZipError,
} from "@belljar/sdk";
import {
  type CliCommandSpec,
  emitError,
  emitOutput,
  flag,
  formatCommandUsage,
  getTrimmedString,
  option,
  type ParsedCliArgs,
  parseCommandArgs,
} from "./args.ts";
import * as Browse from "./browse-state.ts";

const SPEC: CliCommandSpec = {
  name: "extension",
  usageLine: "extension <ls|upload|inspect|rm> [args] [options]",
  summary:
    "Manage confined Manifest V3 Chrome extensions on a daemon or router with an artifact store. " +
    "ls | upload <id> <dirOrZip> | inspect <id> | rm <id>. Load them with browse open --extension-id <id>",
  allowPositionals: true,
  options: {
    endpoint: option("<url>", "Remote daemon or router (or BELLJAR_ENDPOINT; default: the local daemon)"),
    "api-key-file": option("<path>", "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)"),
    json: flag("Emit JSON output"),
  },
};

const ARITY: Readonly<Record<string, number>> = { ls: 0, upload: 2, inspect: 1, rm: 1 };

async function connect(values: ParsedCliArgs["values"]): Promise<RemoteExtensionsClient> {
  const keyFile =
    getTrimmedString(values["api-key-file"]) ?? getTrimmedString(process.env.BELLJAR_API_KEY_FILE);
  const apiKey = keyFile === undefined ? undefined : readFileSync(keyFile, "utf8").trim();
  if (keyFile !== undefined && !apiKey) throw new Error(`API key file ${keyFile} is empty`);
  const explicitEndpoint = getTrimmedString(values.endpoint);
  const ep = await Browse.resolveOrStartBrowseEndpoint({
    ...(explicitEndpoint ? { explicitEndpoint } : {}),
    ...(apiKey ? { apiKey } : {}),
  });
  return new RemoteExtensionsClient(ep.endpoint, ep.apiKey, globalThis.fetch.bind(globalThis));
}

const summary = (r: ExtensionRecord) =>
  `${r.extensionId}\t${r.name}\tv${r.version}\t${r.bytes} B\tsha256=${r.sha256}`;

function details(r: ExtensionRecord): string {
  const list = (xs: readonly string[]) => (xs.length === 0 ? "(none)" : xs.join(", "));
  return [
    `${r.extensionId}: ${r.name} v${r.version} (MV${r.manifestVersion})`,
    `  permissions:          ${list(r.permissions)}`,
    `  optional permissions: ${list(r.optionalPermissions)}`,
    `  host permissions:     ${list(r.hostPermissions)}`,
    ...(r.optionalHostPermissions?.length
      ? [`  optional host perms:  ${list(r.optionalHostPermissions)}`]
      : []),
    `  files: ${r.fileCount}  zip: ${r.bytes} B  unpacked: ${r.unpackedBytes} B`,
    `  sha256: ${r.sha256}`,
  ].join("\n");
}

async function run(
  sub: string,
  [id = "", source = ""]: readonly string[],
  values: ParsedCliArgs["values"],
  jsonOnly: boolean,
): Promise<number> {
  const client = await connect(values);
  const done = (payload: object, text: string) => {
    emitOutput(jsonOnly, { ok: true, ...payload }, text);
    return Browse.EXIT_OK;
  };
  if (sub === "ls") {
    const extensions = await client.list();
    return done(
      { extensions },
      extensions.length === 0 ? "No extensions" : extensions.map(summary).join("\n"),
    );
  }
  if (sub === "upload") {
    const extension = await client.upload(id, source);
    return done({ extension }, `Uploaded ${summary(extension)}`);
  }
  if (sub === "inspect") {
    const extension = await client.get(id);
    if (!extension) return emitError(jsonOnly, "not_found", `Extension ${id} not found`, Browse.EXIT_ERROR);
    return done({ extension }, details(extension));
  }
  if (!(await client.delete(id))) {
    return emitError(jsonOnly, "not_found", `Extension ${id} not found`, Browse.EXIT_ERROR);
  }
  return done({ deleted: true, extensionId: id }, `Deleted extension ${id}`);
}

export async function runExtensionCommand(argv: readonly string[]): Promise<number> {
  const usage = formatCommandUsage(SPEC);
  const parsed = parseCommandArgs(argv, SPEC.options, true, usage);
  if (parsed.kind === "help") {
    console.log(usage);
    return Browse.EXIT_OK;
  }
  const jsonOnly = argv.includes("--json");
  if (parsed.kind === "error") return emitError(jsonOnly, "bad_request", parsed.message, Browse.EXIT_ERROR);
  const [sub = "", ...args] = parsed.positionals;
  const arity = Object.hasOwn(ARITY, sub) ? ARITY[sub] : undefined;
  if (arity === undefined || args.length !== arity) {
    return emitError(
      jsonOnly,
      "bad_request",
      `Usage: belljar ${SPEC.usageLine}\n\n${usage}`,
      Browse.EXIT_ERROR,
    );
  }
  try {
    return await run(sub, args, parsed.values, jsonOnly);
  } catch (error) {
    if (error instanceof RemoteHttpError) {
      const refused = error.status === 401 || error.status === 403;
      const exit = refused ? Browse.EXIT_UNAUTHORIZED_OR_REFUSED : Browse.EXIT_ERROR;
      return emitError(jsonOnly, error.reason ?? error.code, error.message, exit);
    }
    if (error instanceof ExtensionValidationError || error instanceof ZipError) {
      return emitError(jsonOnly, error.reason, error.message, Browse.EXIT_UNAUTHORIZED_OR_REFUSED);
    }
    return emitError(jsonOnly, "extension_failed", error instanceof Error ? error.message : String(error), 1);
  }
}
