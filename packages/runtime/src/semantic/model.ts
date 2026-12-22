// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { isLoopbackHost } from "@belljar/contracts";

/**
 * The optional model port behind natural-language act, observe and extract. A model only proposes;
 * Belljar's executor still runs the typed step and writes the receipt. There is no default endpoint and
 * no fallback: an unset or unreachable model is a typed failure, never a silent switch to another host.
 */
export type SemanticErrorCode =
  | "model_not_configured"
  | "model_unavailable"
  | "model_output_invalid"
  | "invalid_schema"
  | "invalid_instruction"
  | "ambiguous_target"
  | "target_not_found"
  | "secret_not_authorized"
  | "pricing_required_for_cost_cap";

export class SemanticError extends Error {
  override readonly name = "SemanticError";
  constructor(
    readonly code: SemanticErrorCode,
    message: string,
    /** Refs that matched when the target was ambiguous or missing. */
    readonly candidates: readonly string[] = [],
    /** Set when the provider already answered 200, so the call is billed (with usage when reported). */
    readonly billing?: { readonly usage?: ModelUsage },
  ) {
    super(message);
  }
}

/** The server refused the reply schema before generating. Ask again without it; the port no longer sends it. */
export class ReplySchemaRejectedError extends SemanticError {}

export interface ModelMessage {
  readonly role: "system" | "user";
  readonly content: string;
}

export interface ModelUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface ModelCompletionResult {
  readonly content: string;
  readonly usage?: ModelUsage;
}

export interface ModelCallOptions {
  /** Completion-token ceiling sent on the wire as `max_tokens`; cost caps rely on the port honoring it. */
  readonly maxTokens?: number;
  /** JSON schema the reply must match, for servers with structured output. */
  readonly replySchema?: Readonly<Record<string, unknown>>;
}

export interface ModelPort {
  /** Stable label for transcripts, e.g. `openai-compatible:qwen3@http://127.0.0.1:11434/v1`. */
  readonly id: string;
  /**
   * Returns the model's raw text reply. Throws `SemanticError("model_unavailable")` without `billing` only
   * when the request provably never reached the provider (connect/DNS failure, non-2xx answer, or aborted
   * before dispatch); a timeout or abort after dispatch, and any failure after a 200, must carry `billing`.
   */
  complete(
    messages: readonly ModelMessage[],
    signal?: AbortSignal,
    options?: ModelCallOptions,
  ): Promise<string>;
  /** Optional usage-aware completion returning raw text plus provider-reported token counts. */
  completeWithUsage?(
    messages: readonly ModelMessage[],
    signal?: AbortSignal,
    options?: ModelCallOptions,
  ): Promise<ModelCompletionResult>;
}

export interface OpenAICompatibleModelOptions {
  /** Base URL that serves `POST /chat/completions`, e.g. `http://127.0.0.1:11434/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  /** Sent as a bearer token. Plain http is refused with a key unless the host is loopback. */
  readonly apiKey?: string;
  /** Per-call deadline (default 180 s: a local model may first have to load). */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 180_000;

/** Any server that speaks OpenAI-style `/chat/completions` (Ollama, vLLM, LM Studio, llama.cpp, hosted). */
export function createOpenAICompatibleModel(options: OpenAICompatibleModelOptions): ModelPort {
  const base = parseBaseUrl(options.baseUrl);
  if (base.protocol === "http:" && !isLoopbackHost(base.hostname))
    throw new SemanticError("model_not_configured", "model URL must be https unless the host is loopback");
  if (!options.model.trim()) throw new SemanticError("model_not_configured", "model name is empty");
  const endpoint = `${base.href.replace(/\/$/, "")}/chat/completions`;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let structured = true;
  const completeWithUsage = async (
    messages: readonly ModelMessage[],
    signal?: AbortSignal,
    callOptions?: ModelCallOptions,
  ): Promise<ModelCompletionResult> => {
    const maxTokens = callOptions?.maxTokens;
    if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1))
      throw new SemanticError("invalid_instruction", "maxTokens must be a positive integer");
    if (signal?.aborted)
      throw new SemanticError(
        "model_unavailable",
        `model call aborted before dispatch: ${describe(signal.reason)}`,
      );
    const deadline = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const replySchema = structured ? callOptions?.replySchema : undefined;
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: options.model,
          messages,
          temperature: 0,
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          ...(replySchema
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: { name: "reply", strict: true, schema: replySchema },
                },
              }
            : {}),
        }),
        signal: combined,
      });
    } catch (error) {
      // Only a failure to connect proves the request never reached the provider. A timeout or abort after
      // dispatch may still be billed for a full generation, so it settles the whole reservation. The abort is
      // checked first: a propagated abort reason can carry a connect code from some other operation.
      const billing = !combined.aborted && neverSent(error) ? undefined : {};
      throw new SemanticError(
        "model_unavailable",
        deadline.aborted && !signal?.aborted
          ? `model ${options.model} did not answer within ${timeoutMs / 1_000} s: use a smaller or faster model, or raise BELLJAR_MODEL_TIMEOUT_MS (timeoutMs in the SDK)`
          : `model ${endpoint} unreachable: ${describe(error)}`,
        [],
        billing,
      );
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      // Thrown, not retried here, so that every request passes the caller's budget.
      if (replySchema && res.status === 400) structured = false;
      const Failure = replySchema && res.status === 400 ? ReplySchemaRejectedError : SemanticError;
      throw new Failure(
        "model_unavailable",
        `model ${endpoint} answered ${res.status}: ${detail.slice(0, 200)}`,
      );
    }
    // From here the provider accepted the call, so every failure is billed.
    const text = await res.text().catch((error: unknown) => {
      throw new SemanticError(
        "model_unavailable",
        `model ${endpoint} reply unreadable: ${describe(error)}`,
        [],
        {},
      );
    });
    const parsed = parseChatReply(text);
    if (parsed.content === undefined) {
      const billing = parsed.usage ? { usage: parsed.usage } : {};
      throw new SemanticError(
        "model_output_invalid",
        "model reply has no choices[0].message.content string",
        [],
        billing,
      );
    }
    return parsed.usage ? { content: parsed.content, usage: parsed.usage } : { content: parsed.content };
  };
  return {
    id: `openai-compatible:${options.model}@${base.origin}${base.pathname.replace(/\/$/, "")}`,
    completeWithUsage,
    complete: async (messages, signal, callOptions) =>
      (await completeWithUsage(messages, signal, callOptions)).content,
  };
}

/**
 * The operator's model from `BELLJAR_MODEL_URL` + `BELLJAR_MODEL` (key from `BELLJAR_MODEL_API_KEY_FILE`
 * or `BELLJAR_MODEL_API_KEY`, deadline from `BELLJAR_MODEL_TIMEOUT_MS`). Returns null when no URL is set; flags passed in `overrides` win.
 */
export function modelFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  overrides: { readonly url?: string; readonly model?: string } = {},
): ModelPort | null {
  const baseUrl = overrides.url ?? env.BELLJAR_MODEL_URL?.trim();
  if (!baseUrl) return null;
  const model = overrides.model ?? env.BELLJAR_MODEL?.trim();
  if (!model)
    throw new SemanticError("model_not_configured", "set BELLJAR_MODEL (or --model) with the model URL");
  const keyFile = env.BELLJAR_MODEL_API_KEY_FILE?.trim();
  const apiKey = keyFile ? readFileSync(keyFile, "utf8").trim() : env.BELLJAR_MODEL_API_KEY?.trim();
  const rawTimeout = env.BELLJAR_MODEL_TIMEOUT_MS?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : undefined;
  if (timeoutMs !== undefined && !(Number.isSafeInteger(timeoutMs) && timeoutMs > 0))
    throw new SemanticError("model_not_configured", "BELLJAR_MODEL_TIMEOUT_MS must be a positive integer");
  return createOpenAICompatibleModel({
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

function parseBaseUrl(raw: string): URL {
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  } catch (error) {
    throw new SemanticError("model_not_configured", `model URL is invalid: ${describe(error)}`);
  }
  throw new SemanticError("model_not_configured", "model URL must be http(s)");
}

function parseChatReply(body: string): { content?: string; usage?: ModelUsage } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  const obj = parsed as { choices?: unknown; usage?: unknown } | null;
  const choices = obj?.choices;
  const content = Array.isArray(choices)
    ? (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content
    : undefined;
  const usage = parseUsage(obj?.usage);
  return { ...(typeof content === "string" ? { content } : {}), ...(usage ? { usage } : {}) };
}

function parseUsage(raw: unknown): ModelUsage | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
  const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const prompt = isCount(obj.prompt_tokens) ? obj.prompt_tokens : undefined;
  const completion = isCount(obj.completion_tokens) ? obj.completion_tokens : undefined;
  const total = isCount(obj.total_tokens) ? obj.total_tokens : undefined;
  if (prompt !== undefined && completion !== undefined) {
    const sum = prompt + completion;
    return {
      promptTokens: prompt,
      completionTokens: completion,
      totalTokens: total !== undefined && total >= sum ? total : sum,
    };
  }
  if (total !== undefined && prompt === undefined && completion === undefined) {
    return { promptTokens: 0, completionTokens: 0, totalTokens: total };
  }
  return undefined;
}

/** DNS and connect failures: the request body never left this host. */
const PRE_CONNECT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
function neverSent(error: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  const cause = (error as { cause?: unknown } | null)?.cause;
  return [code(error), code(cause)].some((c) => typeof c === "string" && PRE_CONNECT.has(c));
}
const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
