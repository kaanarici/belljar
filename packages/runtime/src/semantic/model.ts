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
  | "secret_not_authorized";

export class SemanticError extends Error {
  override readonly name = "SemanticError";
  constructor(
    readonly code: SemanticErrorCode,
    message: string,
    /** Refs that matched when the target was ambiguous or missing. */
    readonly candidates: readonly string[] = [],
  ) {
    super(message);
  }
}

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

export interface ModelPort {
  /** Stable label for transcripts, e.g. `openai-compatible:qwen3@http://127.0.0.1:11434/v1`. */
  readonly id: string;
  /** Returns the model's raw text reply. Throws `SemanticError("model_unavailable")` on transport failure. */
  complete(messages: readonly ModelMessage[], signal?: AbortSignal): Promise<string>;
  /** Optional usage-aware completion returning raw text plus provider-reported token counts. */
  completeWithUsage?(messages: readonly ModelMessage[], signal?: AbortSignal): Promise<ModelCompletionResult>;
}

export interface OpenAICompatibleModelOptions {
  /** Base URL that serves `POST /chat/completions`, e.g. `http://127.0.0.1:11434/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  /** Sent as a bearer token. Plain http is refused with a key unless the host is loopback. */
  readonly apiKey?: string;
  /** Per-call deadline (default 60 s). */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/** Any server that speaks OpenAI-style `/chat/completions` (Ollama, vLLM, LM Studio, llama.cpp, hosted). */
export function createOpenAICompatibleModel(options: OpenAICompatibleModelOptions): ModelPort {
  const base = parseBaseUrl(options.baseUrl);
  if (base.protocol === "http:" && !isLoopbackHost(base.hostname))
    throw new SemanticError("model_not_configured", "model URL must be https unless the host is loopback");
  if (!options.model.trim()) throw new SemanticError("model_not_configured", "model name is empty");
  const endpoint = `${base.href.replace(/\/$/, "")}/chat/completions`;
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const completeWithUsage = async (
    messages: readonly ModelMessage[],
    signal?: AbortSignal,
  ): Promise<ModelCompletionResult> => {
    const deadline = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: options.model, messages, temperature: 0 }),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch (error) {
      throw new SemanticError("model_unavailable", `model ${endpoint} unreachable: ${describe(error)}`);
    }
    const text = await res.text().catch((error: unknown) => {
      throw new SemanticError("model_unavailable", `model ${endpoint} reply unreadable: ${describe(error)}`);
    });
    if (!res.ok)
      throw new SemanticError(
        "model_unavailable",
        `model ${endpoint} answered ${res.status}: ${text.slice(0, 200)}`,
      );
    const parsed = parseChatReply(text);
    if (parsed === undefined)
      throw new SemanticError("model_output_invalid", "model reply has no choices[0].message.content string");
    return parsed;
  };
  return {
    id: `openai-compatible:${options.model}@${base.origin}${base.pathname.replace(/\/$/, "")}`,
    completeWithUsage,
    complete: async (messages, signal) => (await completeWithUsage(messages, signal)).content,
  };
}

/**
 * The operator's model from `BELLJAR_MODEL_URL` + `BELLJAR_MODEL` (key from `BELLJAR_MODEL_API_KEY_FILE`
 * or `BELLJAR_MODEL_API_KEY`). Returns null when no URL is set; flags passed in `overrides` win.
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
  return createOpenAICompatibleModel({ baseUrl, model, ...(apiKey ? { apiKey } : {}) });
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

function parseChatReply(body: string): ModelCompletionResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const obj = parsed as { choices?: unknown; usage?: unknown } | null;
  const choices = obj?.choices;
  const content = Array.isArray(choices)
    ? (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content
    : undefined;
  if (typeof content !== "string") return undefined;
  const usage = parseUsage(obj?.usage);
  return usage ? { content, usage } : { content };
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

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
