// SPDX-License-Identifier: Apache-2.0
// `belljar workspace`, `belljar extension` and `belljar audit`: what a daemon or router keeps between sessions.
import { basename } from "node:path";
import { readSecretFile } from "@belljar/contracts";
import {
  type AuditEventsQuery,
  type ExtensionRecord,
  listAuditEvents,
  RemoteBrowsers,
} from "@belljar/sdk/internal";
import {
  type Answer,
  badRequest,
  CliError,
  type Command,
  type Flags,
  flag,
  type Options,
  option,
} from "./command.ts";
import { SERVER_OPTIONS, serverFor } from "./local-daemon.ts";

interface Subcommand {
  readonly args: number;
  run(server: RemoteBrowsers, args: readonly string[], flags: Flags): Promise<Answer>;
}
const notFound = (what: string) => new CliError("not_found", `${what} not found`);

const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MiB` : `${bytes} B`;

/** The first argument says what to do. */
function serverCommand({
  subcommands,
  options,
  ...about
}: Pick<Command, "usage" | "summary"> & {
  readonly options?: Options;
  readonly subcommands: Readonly<Record<string, Subcommand>>;
}): Command {
  return {
    ...about,
    takes: [1, 3],
    options: { ...SERVER_OPTIONS, ...options, json: flag("Emit JSON output") },
    async run([action = "", ...args], flags) {
      const subcommand = Object.hasOwn(subcommands, action) ? subcommands[action] : undefined;
      if (subcommand?.args !== args.length) throw badRequest(`Usage: belljar ${about.usage}`);
      const { payload, text } = await subcommand.run(new RemoteBrowsers(await serverFor(flags)), args, flags);
      return { payload: { ok: true, ...(payload as object) }, text };
    },
  };
}

export const WORKSPACE = serverCommand({
  usage: "workspace <ls|put|get|rm|delete> <id> [args] [options]",
  summary:
    "Manage persistent workspace files on a daemon or router with an artifact store. " +
    "ls <id> | put <id> <localPath> [--name N] | get <id> <filename> [--out P] | rm <id> <filename> | delete <id>",
  options: {
    name: option("<filename>", "put: name to store the file under (default: the local file's name)"),
    out: option("<path>", "get: write the file here instead of the current directory"),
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
      async run(server, [id = "", path = ""], flags) {
        const file = await server.workspace(id).put(flags.text("name") ?? basename(path), path);
        const text = `${id}/${file.filename}  ${size(file.bytes)}  sha256=${file.sha256}`;
        return { payload: { workspaceId: id, file }, text };
      },
    },
    get: {
      args: 2,
      async run(server, [id = "", filename = ""], flags) {
        const path = flags.text("out") ?? basename(filename);
        const file = await server.workspace(id).get(filename, path);
        const text = `${path}  ${size(file.bytes)}  sha256=${file.sha256}`;
        return { payload: { workspaceId: id, file }, text };
      },
    },
    rm: {
      args: 2,
      async run(server, [id = "", filename = ""]) {
        if (!(await server.workspace(id).delete(filename))) throw notFound(`${id}/${filename}`);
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
});

const summaryOf = (record: ExtensionRecord) =>
  `${record.extensionId}\t${record.name}\tv${record.version}\t${record.bytes} B\tsha256=${record.sha256}`;
const listed = (items: readonly string[]) => items.join(", ") || "(none)";

export const EXTENSION = serverCommand({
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
        if (!extension) throw notFound(`Extension ${id}`);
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
        if (!(await extensions.delete(id))) throw notFound(`Extension ${id}`);
        return { payload: { deleted: true, extensionId: id }, text: `Deleted extension ${id}` };
      },
    },
  },
});

/** Milliseconds since 1970, or a date as people write it. */
function momentFrom(flags: Flags, name: string): number | undefined {
  const value = flags.text(name);
  if (value === undefined) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isSafeInteger(ms)) return ms;
  throw badRequest(`Invalid --${name}: "${value}" (expected epoch ms or ISO-8601)`);
}

export const AUDIT = serverCommand({
  usage: "audit ls [options]",
  summary: "Query a daemon's or router's audit log, newest events first.",
  options: {
    "admin-token-file": option("<file>", "Admin token: every tenant's events (or BELLJAR_ADMIN_TOKEN)"),
    event: option("<type>", "Only events of this type, such as lease.created"),
    lease: option("<id>", "Only events of this lease"),
    principal: option("<id>", "Only events of this principal"),
    since: option("<ms|iso>", "Only events from then on"),
    until: option("<ms|iso>", "Only events before then"),
    limit: option("<n>", "How many"),
    cursor: option("<c>", "Go on from a page's next cursor"),
  },
  subcommands: {
    ls: {
      args: 0,
      async run({ server }, _args, flags) {
        const adminFile = flags.text("admin-token-file");
        const { events, nextCursor } = await listAuditEvents(server, {
          adminToken: adminFile
            ? readSecretFile(adminFile, { label: "Admin token" }).trim()
            : process.env.BELLJAR_ADMIN_TOKEN?.trim() || undefined,
          event: flags.text("event") as AuditEventsQuery["event"],
          leaseId: flags.text("lease"),
          principalId: flags.text("principal"),
          sinceMs: momentFrom(flags, "since"),
          untilMs: momentFrom(flags, "until"),
          limit: flags.whole("limit"),
          cursor: flags.text("cursor"),
        });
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
});
