// SPDX-License-Identifier: Apache-2.0
// `belljar workspace ls|put|get|rm|delete`: persistent files that `browse open --workspace <id>` mounts.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { RemoteArtifactsClient, RemoteHttpError } from "@belljar/sdk";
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
  name: "workspace",
  usageLine: "workspace <ls|put|get|rm|delete> <id> [args] [options]",
  summary:
    "Manage persistent workspace files on a daemon or router with an artifact store. " +
    "ls <id> | put <id> <localPath> [--name N] | get <id> <filename> [--out P] | rm <id> <filename> | delete <id>",
  allowPositionals: true,
  options: {
    endpoint: option("<url>", "Remote daemon or router (or BELLJAR_ENDPOINT; default: the local daemon)"),
    "api-key-file": option("<path>", "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)"),
    name: option("<filename>", "put: name to store the file under (default: the local file's name)"),
    out: option("<path>", "get: write the file here instead of the current directory"),
    json: flag("Emit JSON output"),
  },
};

const ARITY: Readonly<Record<string, number>> = { ls: 1, put: 2, get: 2, rm: 2, delete: 1 };

async function connect(values: ParsedCliArgs["values"]): Promise<RemoteArtifactsClient> {
  const keyFile =
    getTrimmedString(values["api-key-file"]) ?? getTrimmedString(process.env.BELLJAR_API_KEY_FILE);
  const apiKey = keyFile === undefined ? undefined : readFileSync(keyFile, "utf8").trim();
  if (keyFile !== undefined && !apiKey) throw new Error(`API key file ${keyFile} is empty`);
  const explicitEndpoint = getTrimmedString(values.endpoint);
  const ep = await Browse.resolveOrStartBrowseEndpoint({
    ...(explicitEndpoint ? { explicitEndpoint } : {}),
    ...(apiKey ? { apiKey } : {}),
  });
  return new RemoteArtifactsClient(ep.endpoint, ep.apiKey, globalThis.fetch.bind(globalThis), {
    getHandleForLease: () => undefined,
  });
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MiB` : `${bytes} B`;
}

async function run(
  sub: string,
  args: readonly string[],
  values: ParsedCliArgs["values"],
  jsonOnly: boolean,
): Promise<number> {
  const [id = "", second = ""] = args;
  const workspace = (await connect(values)).workspace(id);
  const done = (payload: object, text: string) => {
    emitOutput(jsonOnly, { ok: true, workspaceId: id, ...payload }, text);
    return Browse.EXIT_OK;
  };
  if (sub === "ls") {
    const files = await workspace.list();
    const lines = files.map((f) => `${f.filename}\t${formatBytes(f.bytes)}\tsha256=${f.sha256}`);
    return done({ files }, files.length === 0 ? `Workspace ${id} is empty` : lines.join("\n"));
  }
  if (sub === "put") {
    const filename = getTrimmedString(values.name) ?? basename(second);
    const file = await workspace.put(filename, second);
    return done({ file }, `${id}/${file.filename}  ${formatBytes(file.bytes)}  sha256=${file.sha256}`);
  }
  if (sub === "get") {
    const out = getTrimmedString(values.out) ?? basename(second);
    const file = await workspace.get(second, out);
    return done({ file }, `${file.path ?? out}  ${formatBytes(file.bytes)}  sha256=${file.sha256}`);
  }
  if (sub === "rm") {
    const deleted = await workspace.delete(second);
    if (!deleted) return emitError(jsonOnly, "not_found", `${id}/${second} not found`, Browse.EXIT_ERROR);
    return done({ deleted: true, filename: second }, `Deleted ${id}/${second}`);
  }
  const { deletedFiles } = await workspace.destroy();
  return done({ deleted: true, deletedFiles }, `Deleted workspace ${id} (${deletedFiles} files)`);
}

export async function runWorkspaceCommand(argv: readonly string[]): Promise<number> {
  const usage = formatCommandUsage(SPEC);
  const parsed = parseCommandArgs(argv, SPEC.options, true, usage);
  if (parsed.kind === "help") {
    console.log(usage);
    return Browse.EXIT_OK;
  }
  const jsonOnly = argv.includes("--json");
  if (parsed.kind === "error") return emitError(jsonOnly, "bad_request", parsed.message, Browse.EXIT_ERROR);
  const [sub = "", ...args] = parsed.positionals;
  const arity = ARITY[sub];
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
    return emitError(jsonOnly, "workspace_failed", error instanceof Error ? error.message : String(error), 1);
  }
}
