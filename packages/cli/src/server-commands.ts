// SPDX-License-Identifier: Apache-2.0
// `belljar workspace`, `belljar extension` and `belljar audit`: what a daemon or router keeps between sessions.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { AuditEventsQuery } from "@belljar/sdk";
import {
  CatalogOpError,
  type ExtensionRecord,
  ExtensionValidationError,
  listAuditEvents,
  RemoteBrowsers,
  RemoteHttpError,
  ZipError,
} from "@belljar/sdk";
import * as Args from "./args.ts";
import * as Browse from "./browse-state.ts";

type Values = Args.ParsedCliArgs["values"];
interface Answer {
  readonly payload: object;
  readonly text: string;
}
interface Subcommand {
  readonly args: number;
  run(server: RemoteBrowsers, args: readonly string[], values: Values): Promise<Answer>;
}
interface ServerCommand {
  readonly usage: string;
  readonly summary: string;
  readonly options?: Args.CliOptionSpecMap;
  readonly subcommands: Readonly<Record<string, Subcommand>>;
}
class NotFound extends Error {}

const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MiB` : `${bytes} B`;

const workspace: ServerCommand = {
  usage: "workspace <ls|put|get|rm|delete> <id> [args] [options]",
  summary:
    "Manage persistent workspace files on a daemon or router with an artifact store. " +
    "ls <id> | put <id> <localPath> [--name N] | get <id> <filename> [--out P] | rm <id> <filename> | delete <id>",
  options: {
    name: Args.option("<filename>", "put: name to store the file under (default: the local file's name)"),
    out: Args.option("<path>", "get: write the file here instead of the current directory"),
  },
  subcommands: {
    ls: {
      args: 1,
      async run(server, [id = ""]) {
        const files = await server.workspace(id).list();
        const lines = files.map((file) => `${file.filename}\t${size(file.bytes)}\tsha256=${file.sha256}`);
        return {
          payload: { workspaceId: id, files },
          text: lines.length ? lines.join("\n") : `Workspace ${id} is empty`,
        };
      },
    },
    put: {
      args: 2,
      async run(server, [id = "", path = ""], { name }) {
        const file = await server.workspace(id).put(Args.getTrimmedString(name) ?? basename(path), path);
        const text = `${id}/${file.filename}  ${size(file.bytes)}  sha256=${file.sha256}`;
        return { payload: { workspaceId: id, file }, text };
      },
    },
    get: {
      args: 2,
      async run(server, [id = "", filename = ""], { out }) {
        const path = Args.getTrimmedString(out) ?? basename(filename);
        const file = await server.workspace(id).get(filename, path);
        const text = `${path}  ${size(file.bytes)}  sha256=${file.sha256}`;
        return { payload: { workspaceId: id, file }, text };
      },
    },
    rm: {
      args: 2,
      async run(server, [id = "", filename = ""]) {
        if (!(await server.workspace(id).delete(filename))) throw new NotFound(`${id}/${filename} not found`);
        return { payload: { workspaceId: id, deleted: true, filename }, text: `Deleted ${id}/${filename}` };
      },
    },
    delete: {
      args: 1,
      async run(server, [id = ""]) {
        const { deletedFiles } = await server.workspace(id).destroy();
        return {
          payload: { workspaceId: id, deleted: true, deletedFiles },
          text: `Deleted workspace ${id} (${deletedFiles} files)`,
        };
      },
    },
  },
};

const summaryOf = (record: ExtensionRecord) =>
  `${record.extensionId}\t${record.name}\tv${record.version}\t${record.bytes} B\tsha256=${record.sha256}`;
const listed = (items: readonly string[]) => items.join(", ") || "(none)";

const extension: ServerCommand = {
  usage: "extension <ls|upload|inspect|rm> [args] [options]",
  summary:
    "Manage confined Manifest V3 Chrome extensions on a daemon or router with an artifact store. " +
    "ls | upload <id> <dirOrZip> | inspect <id> | rm <id>. Load them with browse open --extension-id <id>",
  subcommands: {
    ls: {
      args: 0,
      async run({ extensions: kept }) {
        const extensions = await kept.list();
        return { payload: { extensions }, text: extensions.map(summaryOf).join("\n") || "No extensions" };
      },
    },
    upload: {
      args: 2,
      async run({ extensions }, [id = "", source = ""]) {
        const extension = await extensions.upload(id, source);
        return { payload: { extension }, text: `Uploaded ${summaryOf(extension)}` };
      },
    },
    inspect: {
      args: 1,
      async run({ extensions }, [id = ""]) {
        const extension = await extensions.get(id);
        if (!extension) throw new NotFound(`Extension ${id} not found`);
        const text = [
          `${id}: ${extension.name} v${extension.version} (MV${extension.manifestVersion})`,
          `  permissions:          ${listed(extension.permissions)}`,
          `  optional permissions: ${listed(extension.optionalPermissions)}`,
          `  host permissions:     ${listed(extension.hostPermissions)}`,
          `  optional host perms:  ${listed(extension.optionalHostPermissions)}`,
          `  files: ${extension.fileCount}  zip: ${extension.bytes} B  unpacked: ${extension.unpackedBytes} B`,
          `  sha256: ${extension.sha256}`,
        ];
        return { payload: { extension }, text: text.join("\n") };
      },
    },
    rm: {
      args: 1,
      async run({ extensions }, [id = ""]) {
        if (!(await extensions.delete(id))) throw new NotFound(`Extension ${id} not found`);
        return { payload: { deleted: true, extensionId: id }, text: `Deleted extension ${id}` };
      },
    },
  },
};

/** Milliseconds since 1970, or a date as people write it. */
function moment(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isSafeInteger(ms)) return ms;
  throw new Error(`Invalid --${name}: "${value}" (expected epoch ms or ISO-8601)`);
}

const audit: ServerCommand = {
  usage: "audit ls [options]",
  summary: "Query a daemon's or router's audit log, newest events first.",
  options: {
    "admin-token-file": Args.option("<file>", "Admin token: every tenant's events (or BELLJAR_ADMIN_TOKEN)"),
    event: Args.option("<type>", "Only events of this type, such as lease.created"),
    lease: Args.option("<id>", "Only events of this lease"),
    principal: Args.option("<id>", "Only events of this principal"),
    since: Args.option("<ms|iso>", "Only events from then on"),
    until: Args.option("<ms|iso>", "Only events before then"),
    limit: Args.option("<n>", "How many"),
    cursor: Args.option("<c>", "Go on from a page's next cursor"),
  },
  subcommands: {
    ls: {
      args: 0,
      async run({ server }, _args, values) {
        const text = (name: string) => Args.getTrimmedString(values[name]);
        const adminFile = text("admin-token-file");
        const limit = text("limit");
        const query: AuditEventsQuery = {
          adminToken: adminFile
            ? readFileSync(adminFile, "utf8").trim()
            : process.env.BELLJAR_ADMIN_TOKEN?.trim() || undefined,
          event: text("event") as AuditEventsQuery["event"],
          leaseId: text("lease"),
          principalId: text("principal"),
          sinceMs: moment("since", text("since")),
          untilMs: moment("until", text("until")),
          limit: limit === undefined ? undefined : Number(limit),
          cursor: text("cursor"),
        };
        const { events, nextCursor } = await listAuditEvents(server, query);
        const rows = events.map(({ tsMs, event, outcome, principalId, leaseId, reason }) =>
          [new Date(tsMs).toISOString(), event, outcome, principalId, leaseId, reason]
            .map((cell) => cell ?? "-")
            .join("  "),
        );
        if (nextCursor) rows.push(`Next cursor: ${nextCursor}`);
        return { payload: { events, nextCursor }, text: rows.join("\n") || "No audit events matched." };
      },
    },
  },
};

const COMMANDS = { workspace, extension, audit };
export type ServerCommandName = keyof typeof COMMANDS;

export async function runServerCommand(name: ServerCommandName, argv: readonly string[]): Promise<number> {
  const { usage: usageLine, summary, options, subcommands }: ServerCommand = COMMANDS[name];
  const allOptions = {
    endpoint: Args.option(
      "<url>",
      "Remote daemon or router (or BELLJAR_ENDPOINT; default: the local daemon)",
    ),
    "api-key-file": Args.option(
      "<path>",
      "API key for --endpoint (or BELLJAR_API_KEY_FILE / BELLJAR_API_KEY)",
    ),
    ...options,
    json: Args.flag("Emit JSON output"),
  };
  const usage = Args.formatCommandUsage({
    name,
    usageLine,
    summary,
    options: allOptions,
    allowPositionals: true,
  });
  const parsed = Args.parseCommandArgs(argv, allOptions, true, usage);
  if (parsed.kind === "help") {
    console.log(usage);
    return Browse.EXIT_OK;
  }
  const isJson = argv.includes("--json");
  const fail = (code: string, message: string, exit = Browse.EXIT_ERROR) =>
    Args.emitError(isJson, code, message, exit);
  if (parsed.kind === "error") return fail("bad_request", parsed.message);
  const [sub = "", ...args] = parsed.positionals;
  const command = Object.hasOwn(subcommands, sub) ? subcommands[sub] : undefined;
  if (command?.args !== args.length) return fail("bad_request", `Usage: belljar ${usageLine}\n\n${usage}`);
  try {
    const keyFile =
      Args.getTrimmedString(parsed.values["api-key-file"]) ?? process.env.BELLJAR_API_KEY_FILE?.trim();
    const { endpoint, apiKey } = await Browse.resolveOrStartBrowseEndpoint({
      explicitEndpoint: Args.getTrimmedString(parsed.values.endpoint),
      apiKey: keyFile ? readFileSync(keyFile, "utf8").trim() : undefined,
    });
    const server = new RemoteBrowsers({ endpoint, apiKey });
    const { payload, text } = await command.run(server, args, parsed.values);
    Args.emitOutput(isJson, { ok: true, ...payload }, text);
    return Browse.EXIT_OK;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof NotFound) return fail("not_found", message);
    if (error instanceof ExtensionValidationError || error instanceof ZipError)
      return fail(error.reason, message, Browse.EXIT_UNAUTHORIZED_OR_REFUSED);
    if (!(error instanceof RemoteHttpError || error instanceof CatalogOpError))
      return fail(`${name}_failed`, message);
    const isRefused = error.status === 401 || error.status === 403;
    return fail(
      error.reason ?? error.code,
      message,
      isRefused ? Browse.EXIT_UNAUTHORIZED_OR_REFUSED : Browse.EXIT_ERROR,
    );
  }
}
