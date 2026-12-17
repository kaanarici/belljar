// SPDX-License-Identifier: Apache-2.0
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

export interface CliInvocation {
  readonly command: string;
  readonly args: string[];
  readonly compiled: boolean;
}

export function isCompiledBinary(
  moduleUrl: string = import.meta.url,
  moduleDir: string = import.meta.dir,
): boolean {
  return (
    moduleUrl.startsWith("file:///$bunfs/") ||
    moduleDir === "/$bunfs" ||
    moduleDir.startsWith("/$bunfs/") ||
    moduleDir.startsWith("B:/~BUN/") ||
    moduleDir.startsWith("B:\\~BUN\\")
  );
}

export function resolveCliExecutablePath(execPath: string = process.execPath): string {
  const abs = resolve(execPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Resolves how to re-invoke this Belljar CLI for a subcommand (local daemon auto-start or MCP stdio).
 * Compiled executables invoke themselves directly with an absolute path; source checkouts and packaged
 * tarballs invoke Bun with their entrypoint script.
 */
export function resolveSelfInvocation(
  subcommandArgs: readonly string[],
  options: {
    execPath?: string;
    moduleUrl?: string;
    moduleDir?: string;
  } = {},
): CliInvocation {
  const execPath = options.execPath ?? process.execPath;
  const moduleUrl = options.moduleUrl ?? import.meta.url;
  const moduleDir = options.moduleDir ?? import.meta.dir;
  if (isCompiledBinary(moduleUrl, moduleDir)) {
    return {
      command: resolveCliExecutablePath(execPath),
      args: [...subcommandArgs],
      compiled: true,
    };
  }
  const cliTs = resolve(moduleDir, "cli.ts");
  if (existsSync(cliTs)) {
    return { command: execPath, args: [cliTs, ...subcommandArgs], compiled: false };
  }
  const binWrapper = resolve(moduleDir, "../bin/belljar");
  if (existsSync(binWrapper)) {
    return { command: execPath, args: [binWrapper, ...subcommandArgs], compiled: false };
  }
  return {
    command: resolveCliExecutablePath(execPath),
    args: [...subcommandArgs],
    compiled: true,
  };
}
