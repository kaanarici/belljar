// SPDX-License-Identifier: Apache-2.0
// Python target emitter for the operation catalog generator (slice 03b).
import {
  CATALOG_VERSION_HEADER,
  type CatalogFieldSpec,
  type OperationCatalog,
} from "../packages/contracts/src/catalog.ts";
import { LOCAL_DAEMON_SPEC, renderPythonLocalDaemon } from "./catalog-gen-daemon.ts";

function pascalCase(name: string): string {
  return name.replace(/(^|_)(\w)/g, (_, __, ch: string) => ch.toUpperCase());
}

function snakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function pyFieldType(field: CatalogFieldSpec): string {
  if (field.enum && field.enum.length > 0) {
    return `Literal[${field.enum.map((v) => JSON.stringify(v)).join(", ")}]`;
  }
  if (field.type === "integer") return "int";
  if (field.type === "boolean") return "bool";
  return "str";
}

function pyBool(value: boolean): string {
  return value ? "True" : "False";
}

function renderPythonCatalogTypes(catalog: OperationCatalog): string {
  const opNames = Object.keys(catalog.ops);
  const errorEntries = Object.entries(catalog.errors);
  const lines: string[] = [
    "# SPDX-License-Identifier: Apache-2.0",
    "# GENERATED from packages/contracts/src/catalog.ts. Do not edit.",
    "from __future__ import annotations",
    "",
    "from typing import Any, Literal, Protocol, TypedDict",
    "",
    `GENERATED_CATALOG_VERSION: str = ${JSON.stringify(catalog.version)}`,
    `GENERATED_CATALOG_MIN_CLIENT: str = ${JSON.stringify(catalog.minClient)}`,
    `CATALOG_VERSION_HEADER: str = ${JSON.stringify(CATALOG_VERSION_HEADER)}`,
    `STATE_HEADER: str = ${JSON.stringify(LOCAL_DAEMON_SPEC.stateHeader)}`,
    `STATE_HEADER_NONE: str = ${JSON.stringify(LOCAL_DAEMON_SPEC.stateNone)}`,
    `MAX_RESPONSE_BYTES: int = ${LOCAL_DAEMON_SPEC.maxResponseBytes}`,
    "",
    `CatalogOpName = Literal[${opNames.map((n) => JSON.stringify(n)).join(", ")}]`,
    `CATALOG_OP_NAMES: tuple[str, ...] = (${opNames.map((n) => JSON.stringify(n)).join(", ")},)`,
    "",
    "CATALOG_ERRORS: dict[str, tuple[int, bool]] = {",
    ...errorEntries.map(
      ([code, spec]) => `    ${JSON.stringify(code)}: (${spec.status}, ${pyBool(spec.retryable)}),`,
    ),
    "}",
    "",
    "CATALOG_OP_FIELDS: dict[str, dict[str, str]] = {",
  ];

  for (const [opName, op] of Object.entries(catalog.ops)) {
    const pairs = Object.keys(op.input).map((k) => `${JSON.stringify(snakeCase(k))}: ${JSON.stringify(k)}`);
    lines.push(`    ${JSON.stringify(opName)}: {`);
    for (const pair of pairs) lines.push(`        ${pair},`);
    lines.push("    },");
  }
  lines.push("}", "");

  for (const [opName, op] of Object.entries(catalog.ops)) {
    lines.push(`class ${pascalCase(opName)}CatalogInput(TypedDict, total=False):`);
    const fields = Object.entries(op.input);
    if (fields.length === 0) {
      lines.push("    pass");
    } else {
      for (const [fieldName, field] of fields) {
        lines.push(`    ${fieldName}: ${pyFieldType(field)}`);
      }
    }
    lines.push("", "");
  }

  lines.push(
    "class CatalogTransport(Protocol):",
    '    transport_kind: Literal["local", "remote"]',
    "",
    "    def invoke(",
    "        self,",
    "        op: str,",
    "        args: dict[str, Any],",
    "        *,",
    "        client_version: str | None = None,",
    "    ) -> dict[str, Any]: ...",
    "",
  );
  return lines.join("\n");
}

function renderPythonCatalogClient(catalog: OperationCatalog, frozenVersion?: string): string {
  const version = frozenVersion ?? catalog.version;
  const isNMinusOne = frozenVersion !== undefined;
  const className = isNMinusOne ? "CatalogClientV10" : "CatalogClient";
  const transportImport = isNMinusOne
    ? "from ..catalog_types import CatalogTransport"
    : "from .catalog_types import CatalogTransport";
  const usesLiteral = Object.values(catalog.ops).some((op) =>
    Object.values(op.input).some((f) => f.enum && f.enum.length > 0),
  );
  const typingImport = usesLiteral ? "from typing import Any, Literal" : "from typing import Any";

  const lines: string[] = [
    "# SPDX-License-Identifier: Apache-2.0",
    `# GENERATED from packages/contracts/src/catalog.ts (v${version}). Do not edit.`,
    "from __future__ import annotations",
    "",
    typingImport,
    "",
    transportImport,
    "",
    `CATALOG_CLIENT_VERSION: str = ${JSON.stringify(version)}`,
    "",
    "",
    `class ${className}:`,
    "    def __init__(self, transport: CatalogTransport) -> None:",
    "        self._transport = transport",
  ];

  for (const [opName, op] of Object.entries(catalog.ops)) {
    const fields = Object.entries(op.input);
    lines.push("");
    if (fields.length === 0) {
      lines.push(`    def ${opName}(self) -> dict[str, Any]:`);
      lines.push(
        `        return self._transport.invoke(${JSON.stringify(opName)}, {}, client_version=CATALOG_CLIENT_VERSION)`,
      );
      continue;
    }
    lines.push(`    def ${opName}(`);
    lines.push("        self,");
    lines.push("        *,");
    for (const [fieldName, field] of fields) {
      const pyName = snakeCase(fieldName);
      const pyType = pyFieldType(field);
      if (field.optional) {
        lines.push(`        ${pyName}: ${pyType} | None = None,`);
      } else {
        lines.push(`        ${pyName}: ${pyType},`);
      }
    }
    lines.push("    ) -> dict[str, Any]:");
    lines.push("        args: dict[str, Any] = {}");
    for (const [fieldName, field] of fields) {
      const pyName = snakeCase(fieldName);
      if (field.optional) {
        lines.push(`        if ${pyName} is not None:`);
        lines.push(`            args[${JSON.stringify(fieldName)}] = ${pyName}`);
      } else {
        lines.push(`        args[${JSON.stringify(fieldName)}] = ${pyName}`);
      }
    }
    lines.push(
      `        return self._transport.invoke(${JSON.stringify(opName)}, args, client_version=CATALOG_CLIENT_VERSION)`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

function renderPythonInit(content: string): string {
  return [
    "# SPDX-License-Identifier: Apache-2.0",
    "# GENERATED from packages/contracts/src/catalog.ts. Do not edit.",
    content,
    "",
  ].join("\n");
}

export function buildPythonGeneratedFiles(
  catalog: OperationCatalog,
  frozen: OperationCatalog,
): Record<string, string> {
  return {
    "sdks/python/src/belljar/_generated/__init__.py": renderPythonInit(
      'from .catalog_client import CATALOG_CLIENT_VERSION, CatalogClient\nfrom .catalog_types import (\n    CATALOG_ERRORS,\n    CATALOG_OP_FIELDS,\n    CATALOG_OP_NAMES,\n    CATALOG_VERSION_HEADER,\n    GENERATED_CATALOG_MIN_CLIENT,\n    GENERATED_CATALOG_VERSION,\n    MAX_RESPONSE_BYTES,\n    STATE_HEADER,\n    STATE_HEADER_NONE,\n    CatalogTransport,\n)\nfrom .local_daemon import (\n    DAEMON_DEFAULT_IDLE_SHUTDOWN_MS,\n    DAEMON_HEALTH_PATH,\n    DAEMON_JOURNAL_FILE,\n    DAEMON_KEY_FILE,\n    DAEMON_LOCATOR_FILE,\n    DAEMON_LOCK_FILE,\n    DAEMON_LOCK_TIMEOUT_S,\n    DAEMON_STARTUP_POLL_S,\n    DAEMON_STARTUP_TIMEOUT_S,\n    DAEMON_STOP_ARGS,\n    DAEMON_STOP_TIMEOUT_S,\n    ENV_ALLOW_LOOPBACK_EGRESS,\n    ENV_BIN,\n    ENV_HOME,\n    ENV_IDLE_SHUTDOWN_MS,\n    ENV_RUNTIME_DIR,\n    ENV_XDG_RUNTIME_DIR,\n    build_daemon_start_args,\n    is_process_alive,\n    run_cli_daemon_stop,\n    with_daemon_lock,\n)\n\n__all__ = [\n    "CATALOG_CLIENT_VERSION",\n    "CATALOG_ERRORS",\n    "CATALOG_OP_FIELDS",\n    "CATALOG_OP_NAMES",\n    "CATALOG_VERSION_HEADER",\n    "DAEMON_DEFAULT_IDLE_SHUTDOWN_MS",\n    "DAEMON_HEALTH_PATH",\n    "DAEMON_JOURNAL_FILE",\n    "DAEMON_KEY_FILE",\n    "DAEMON_LOCATOR_FILE",\n    "DAEMON_LOCK_FILE",\n    "DAEMON_LOCK_TIMEOUT_S",\n    "DAEMON_STARTUP_POLL_S",\n    "DAEMON_STARTUP_TIMEOUT_S",\n    "DAEMON_STOP_ARGS",\n    "DAEMON_STOP_TIMEOUT_S",\n    "ENV_ALLOW_LOOPBACK_EGRESS",\n    "ENV_BIN",\n    "ENV_HOME",\n    "ENV_IDLE_SHUTDOWN_MS",\n    "ENV_RUNTIME_DIR",\n    "ENV_XDG_RUNTIME_DIR",\n    "GENERATED_CATALOG_MIN_CLIENT",\n    "GENERATED_CATALOG_VERSION",\n    "MAX_RESPONSE_BYTES",\n    "STATE_HEADER",\n    "STATE_HEADER_NONE",\n    "CatalogClient",\n    "CatalogTransport",\n    "build_daemon_start_args",\n    "is_process_alive",\n    "run_cli_daemon_stop",\n    "with_daemon_lock",\n]',
    ),
    "sdks/python/src/belljar/_generated/catalog_types.py": renderPythonCatalogTypes(catalog),
    "sdks/python/src/belljar/_generated/catalog_client.py": renderPythonCatalogClient(catalog),
    "sdks/python/src/belljar/_generated/local_daemon.py": renderPythonLocalDaemon(),
    "sdks/python/src/belljar/_generated/v1_0/__init__.py": renderPythonInit(
      'from .catalog_client import CATALOG_CLIENT_VERSION, CatalogClientV10\n\n__all__ = ["CATALOG_CLIENT_VERSION", "CatalogClientV10"]',
    ),
    "sdks/python/src/belljar/_generated/v1_0/catalog_client.py": renderPythonCatalogClient(frozen, "1.0"),
  };
}
