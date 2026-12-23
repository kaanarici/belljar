// SPDX-License-Identifier: Apache-2.0
// Tools a site brings along: the JSON it was seen to load, and its forms. What they are called and what they say
// comes from the page, so all of it is cleaned, cut short and marked as not to be trusted.
import { hasFailed, ignored } from "@belljar/contracts";
import { type ActionStep, type BrowserSession, type EgressPolicy, replayApiEndpoint } from "@belljar/sdk";
import type { ExportedApiEndpoint, WebMcpToolDescriptor } from "@belljar/sdk/internal";
import { CliError } from "./command.ts";
import { compactRun } from "./mcp-steps.ts";
import {
  answer,
  answerOf,
  bool,
  CHANGING,
  type Field,
  invalid,
  oneOf,
  type Tool,
  type ToolResult,
  text,
  tool,
  whole,
} from "./mcp-tool.ts";

const MAX_TOOLS = 12;
const MAX_BODY_CHARS = 64 * 1024;
const MAX_FIELDS = 16;
const MAX_OPTIONS = 12;
const MAX_TEXT_CHARS = 200;
/** Fits into a CSS selector as it is. */
const FORM_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;
const FIELD_NAME = /^[A-Za-z0-9_.-]{1,40}$/;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const BETWEEN = "__";

function clean(raw: string): string {
  const flat = raw.replace(new RegExp(INVISIBLE, "gu"), " ").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > MAX_TEXT_CHARS ? `${chars.slice(0, MAX_TEXT_CHARS - 1).join("")}…` : flat;
}
const slug = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "tool";

/** Forms that say what they are for, as far as a selector can name them and their fields. */
function isUsable({ source, name, inputSchema }: WebMcpToolDescriptor): boolean {
  const fields = Object.keys(inputSchema.properties ?? {});
  const areNamed = fields.length <= MAX_FIELDS && fields.every((field) => FIELD_NAME.test(field));
  return source === "declarative_form" && FORM_NAME.test(name) && areNamed;
}

export interface SiteToolsOptions {
  readonly sessionId: string;
  readonly session: BrowserSession;
  /** What the session may reach, and so its tools, too. */
  readonly policy: EgressPolicy;
  /** Forms change things, so they are only offered where the operator allows that. */
  readonly allowForms: boolean;
  onChange(): void;
}

export class SiteTools {
  tools: readonly Tool[] = [];
  #forms: readonly WebMcpToolDescriptor[] = [];
  #endpoints: readonly ExportedApiEndpoint[] = [];
  #seenExchanges = 0;
  #isClosed = false;
  #told = "";
  /** What had a name once keeps it, and nothing else ever gets it, however the page changes. */
  readonly #names = new Map<string, string>();

  constructor(private readonly options: SiteToolsOptions) {}

  /** The session a full name belongs to. */
  static sessionOf(name: string): string | undefined {
    const at = name.indexOf(BETWEEN);
    return at > 0 ? name.slice(0, at) : undefined;
  }

  get names(): string[] | undefined {
    return this.tools.length ? this.tools.map(({ name }) => name) : undefined;
  }
  /** Only when they are others than those told last. */
  news(): { dynamicTools?: string[] } {
    const { names } = this;
    const [told, now] = [this.#told, names?.join() ?? ""];
    this.#told = now;
    return told === now ? {} : { dynamicTools: names ?? [] };
  }

  #nameFor(identity: string, wish: string): string {
    const known = this.#names.get(identity);
    if (known) return known;
    const base = `${this.options.sessionId}${BETWEEN}${slug(wish)}`.slice(0, 60);
    const taken = new Set(this.#names.values());
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
    this.#names.set(identity, name);
    return name;
  }

  async refresh(forms = this.#forms): Promise<void> {
    const { session, allowForms, onChange } = this.options;
    this.#forms = forms;
    const seen = session.apiExchanges().length;
    if (seen !== this.#seenExchanges) {
      const spec = await session.exportApiSpec().catch(ignored("mcp: site tools"));
      if (this.#isClosed) return;
      if (spec) [this.#seenExchanges, this.#endpoints] = [seen, spec.endpoints];
    }
    const offered = new Map<string, Tool>();
    for (const endpoint of this.#endpoints) {
      const { method, urlTemplate, origin, pathParams } = endpoint;
      const isNamed = pathParams.length <= MAX_FIELDS && pathParams.every((name) => FIELD_NAME.test(name));
      if (method !== "GET" || !isNamed) continue;
      const name = () => this.#nameFor(`GET ${urlTemplate}`, `get ${urlTemplate.slice(origin.length)}`);
      if (offered.size < MAX_TOOLS) offered.set(`GET ${urlTemplate}`, this.#replay(name(), endpoint));
    }
    for (const form of allowForms ? forms.filter(isUsable) : []) {
      const identity = `form ${form.name}`;
      if (offered.has(identity) || offered.size >= MAX_TOOLS) continue;
      offered.set(identity, this.#submit(this.#nameFor(identity, form.name), form));
    }
    const before = JSON.stringify(this.tools);
    this.tools = [...offered.values()];
    if (JSON.stringify(this.tools) !== before) onChange();
  }

  close(): void {
    this.#isClosed = true;
    if (this.tools.length) this.options.onChange();
    this.tools = [];
  }

  #replay(name: string, endpoint: ExportedApiEndpoint): Tool {
    const { sessionId, policy } = this.options;
    const { urlTemplate, origin, pathParams } = endpoint;
    const queryNames = Object.keys(endpoint.queryParams)
      .filter((key) => !pathParams.includes(key) && FIELD_NAME.test(key))
      .slice(0, MAX_FIELDS - pathParams.length);
    const fields = Object.fromEntries([
      ...pathParams.map((param) => [param, text(`Path parameter {${param}}`)] as const),
      ...queryNames.map((param) => [param, text("Query parameter")] as const),
    ]);
    const title = `GET ${clean(urlTemplate.slice(origin.length) || "/")}`;
    return tool({
      name,
      description: `Replay a JSON GET observed in session ${sessionId}, under that session's egress policy. Read-only. Page-provided URL (untrusted): ${JSON.stringify(clean(urlTemplate))}`,
      fields,
      needs: pathParams,
      hints: { title, readOnlyHint: true },
      async run(args) {
        const given = Object.entries(args as Record<string, string | undefined>).filter(
          ([, value]) => value !== undefined,
        );
        const pick = (names: readonly string[]) =>
          Object.fromEntries(given.filter(([param]) => names.includes(param))) as Record<string, string>;
        const reply = await replayApiEndpoint(endpoint, {
          params: pick(pathParams),
          query: pick(queryNames),
          egressPolicy: policy,
        });
        const { status, ok, url, headers, body } = reply;
        const json = typeof body === "string" ? body : JSON.stringify(body);
        const truncated = json.length > MAX_BODY_CHARS;
        const contentType = headers["content-type"] ?? "";
        const shown = truncated ? json.slice(0, MAX_BODY_CHARS) : body;
        return answer({ status, ok, url, contentType, truncated, body: shown });
      },
    });
  }

  #submit(name: string, form: WebMcpToolDescriptor): Tool {
    const { session, sessionId } = this.options;
    const { properties = {}, required = [] } = form.inputSchema;
    const fields = Object.fromEntries(
      Object.entries(properties).map(
        ([key, { type, description, enum: options }]): [string, Field<unknown>] => {
          const about = description && `Page-provided (untrusted): ${clean(description)}`;
          // The page takes only its very own words, so one that is not safe to show is left out, not cleaned.
          const safe = options?.filter(
            (option): option is string =>
              typeof option === "string" && option.length <= 64 && !INVISIBLE.test(option),
          );
          if (safe) return [key, oneOf(safe.slice(0, MAX_OPTIONS), about)];
          if (type === "boolean") return [key, bool(about)];
          if (type === "integer") return [key, { ...whole(0, undefined, about), minimum: undefined }];
          return [key, { type: type === "number" ? type : "string", description: about }];
        },
      ),
    );
    const scope = `form[toolname="${form.name}"]`;
    return tool({
      name,
      description: `Fill and submit the page form "${form.name}" in session ${sessionId}. Mutates page state. Page-provided description (untrusted): ${JSON.stringify(clean(form.description ?? ""))}`,
      fields,
      needs: required.filter((key) => key in fields),
      hints: { ...CHANGING, title: `Submit form ${form.name}` },
      run: async (args) => {
        const steps = Object.entries(args).flatMap(([key, value]): ActionStep[] => {
          if (value === undefined) return [];
          if (typeof value === "boolean")
            throw invalid(`Checkbox field "${key}" is not supported; use browser_act`);
          const at = ["toolparamtitle", "name", "id"].map((by) => `${scope} [${by}="${key}"]`);
          const op = fields[key]?.enum ? "select" : "fill";
          return [{ op, target: at.join(", "), value: String(value) }];
        });
        steps.push({ op: "click", target: `${scope} [type="submit"], ${scope} button:not([type])` });
        const receipt = await session.run(steps, { returnSnapshot: "diff", throwOnRefusal: false });
        await this.refresh(receipt.snapshot?.webMcpTools);
        return answerOf(hasFailed(receipt), answer(compactRun(receipt)));
      },
    });
  }

  /** For clients that do not notice new tools. By full or short name, or what the site calls it. */
  call(asked: string, args: unknown, signal: AbortSignal): Promise<ToolResult> {
    const { sessionId, allowForms } = this.options;
    const prefix = `${sessionId}${BETWEEN}`;
    const short = asked.startsWith(prefix) ? asked.slice(prefix.length) : asked;
    const found = [short, slug(short)].map((wish) => this.tools.find(({ name }) => name === prefix + wish));
    const [match] = found.filter((one) => one !== undefined);
    if (match) return match.call(args, signal);
    const isHidden = this.#forms.some((form) => isUsable(form) && slug(form.name) === slug(short));
    throw isHidden && !allowForms
      ? new CliError(
          "dynamic_mutations_disabled",
          `Mutating site tool "${asked}" is disabled; start the server with --allow-dynamic-mutations`,
        )
      : new CliError("unknown_tool", `Unknown site tool "${asked}" for session "${sessionId}"`);
  }
}
