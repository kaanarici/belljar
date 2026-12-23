// SPDX-License-Identifier: Apache-2.0
// The operator's own model. It only proposes: Belljar takes the steps and writes the receipts. None is implied,
// and one that does not answer is an error, never a reason to ask another.
import { readFileSync } from "node:fs";
import { BelljarError, isLoopbackHost, messageOf } from "@belljar/contracts";

export type AgentErrorCode =
  | "model_not_configured"
  | "model_unavailable"
  | "model_output_invalid"
  | "invalid_schema"
  | "invalid_instruction"
  | "ambiguous_target"
  | "target_not_found"
  | "secret_not_authorized"
  | "nothing_recorded"
  | "pricing_required_for_cost_cap";

/** The model, what it answered or what it was asked was no good. `code` says which. */
export class AgentError extends BelljarError {
  override readonly name: string = "AgentError";
  constructor(
    readonly code: AgentErrorCode | (string & {}),
    message: string,
    /** The elements that fit, where there were several. */
    readonly candidates: readonly string[] = [],
    /** There when the provider may bill the call, with what it used if it said so. */
    readonly billing?: { readonly usage?: ModelUsage },
  ) {
    super(message);
  }
}
/** The server cannot hold its answers to a format. It is asked again in words only. */
export class ReplySchemaRejectedError extends AgentError {}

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
export type ReplySchema = Readonly<Record<string, unknown>>;
export interface ModelCallOptions {
  /** The longest answer. Cost caps rely on it. */
  readonly maxTokens?: number;
  /** JSON schema of the answer, for servers that can hold it to one. */
  readonly replySchema?: ReplySchema;
}

export interface ModelPort {
  /** What transcripts call it, e.g. `openai-compatible:qwen3@http://127.0.0.1:11434/v1`. */
  readonly id: string;
  /**
   * The answer as it came, with what it used if that is known. Throws `AgentError("model_unavailable")` without
   * `billing` only when the provider surely never took the request.
   */
  complete(
    messages: readonly ModelMessage[],
    signal?: AbortSignal,
    options?: ModelCallOptions,
  ): Promise<string | ModelCompletionResult>;
}

export interface OpenAICompatibleModelOptions {
  /** What serves `POST /chat/completions`, e.g. `http://127.0.0.1:11434/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  /** For each call (default 180 s: a local model may first have to load). */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 180_000;
/** The request never left this machine. */
const UNSENT = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EAI_NONAME|ENETUNREACH|EHOSTUNREACH)$/;

/** Any server that speaks OpenAI-style `/chat/completions`: Ollama, vLLM, LM Studio, llama.cpp, hosted ones. */
export function createOpenAICompatibleModel({
  baseUrl,
  model,
  apiKey,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetch: request = fetch,
}: OpenAICompatibleModelOptions): ModelPort {
  const misconfigured = (why: string) => new AgentError("model_not_configured", why);
  const base = URL.parse(baseUrl);
  if (!base || !/^https?:$/.test(base.protocol)) throw misconfigured(`model URL must be http(s): ${baseUrl}`);
  if (base.protocol === "http:" && !isLoopbackHost(base.hostname))
    throw misconfigured("model URL must be https unless the host is loopback");
  if (!model.trim()) throw misconfigured("model name is empty");
  const endpoint = `${base.href.replace(/\/$/, "")}/chat/completions`;
  const headers = {
    "content-type": "application/json",
    ...(apiKey && { authorization: `Bearer ${apiKey}` }),
  };
  let canFormat = true;
  const unavailable = (what: string, billing?: AgentError["billing"]) =>
    new AgentError("model_unavailable", `model ${what}`, [], billing);

  return {
    id: `openai-compatible:${model}@${base.origin}${base.pathname.replace(/\/$/, "")}`,
    async complete(messages, signal, { maxTokens, replySchema } = {}) {
      if (signal?.aborted) throw unavailable(`was not asked: ${messageOf(signal.reason)}`);
      const limit = AbortSignal.timeout(timeoutMs);
      const over = signal ? AbortSignal.any([signal, limit]) : limit;
      const schema = canFormat ? replySchema : undefined;
      const format = schema && {
        type: "json_schema",
        json_schema: { name: "reply", strict: true, schema },
      };
      const asked = { model, messages, temperature: 0, max_tokens: maxTokens, response_format: format };
      let res: Response | undefined;
      let text: string;
      try {
        const init = { method: "POST", redirect: "error", headers, signal: over } as const;
        res = await request(endpoint, { ...init, body: JSON.stringify(asked) });
        text = await res.text();
      } catch (error) {
        const { code, cause } = Object(error);
        // Whatever was sent may be billed in full, also when nobody waited for the answer.
        const isUnsent = !res && !over.aborted && [code, cause?.code].some((one) => UNSENT.test(one));
        const isSlow = limit.aborted && !signal?.aborted;
        const why = isSlow
          ? `${model} did not answer within ${timeoutMs / 1_000} s: use a smaller or faster model, or raise BELLJAR_MODEL_TIMEOUT_MS (timeoutMs in the SDK)`
          : `${endpoint} unreachable: ${messageOf(error)}`;
        throw unavailable(why, isUnsent ? undefined : {});
      }
      if (!res.ok) {
        const why = `model ${endpoint} answered ${res.status}: ${text.slice(0, 200)}`;
        if (!schema || res.status !== 400) throw new AgentError("model_unavailable", why);
        canFormat = false;
        throw new ReplySchemaRejectedError("model_unavailable", why);
      }
      const { content, usage } = readReply(text);
      if (content !== undefined) return { content, usage };
      const none = "model reply has no choices[0].message.content string";
      throw new AgentError("model_output_invalid", none, [], { usage });
    },
  };
}

function readReply(text: string): Partial<ModelCompletionResult> {
  try {
    const { choices, usage = {} } = JSON.parse(text);
    const content = choices?.[0]?.message?.content;
    const [prompt, completion, total] = ["prompt_tokens", "completion_tokens", "total_tokens"].map((name) =>
      Number.isSafeInteger(usage?.[name]) && usage[name] >= 0 ? (usage[name] as number) : undefined,
    );
    const [promptTokens, completionTokens] =
      prompt === undefined || completion === undefined ? [0, 0] : [prompt, completion];
    const totalTokens = Math.max(total ?? 0, promptTokens + completionTokens);
    return {
      content: typeof content === "string" ? content : undefined,
      usage: totalTokens ? { promptTokens, completionTokens, totalTokens } : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * The model that `BELLJAR_MODEL_URL` and `BELLJAR_MODEL` name, unless `overrides` do. Null without a URL. The key
 * comes from `BELLJAR_MODEL_API_KEY_FILE` or `BELLJAR_MODEL_API_KEY`.
 */
export function modelFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  overrides: { readonly url?: string; readonly model?: string } = {},
): ModelPort | null {
  const given = (name: string) => env[`BELLJAR_MODEL${name}`]?.trim() || undefined;
  const baseUrl = overrides.url ?? given("_URL");
  if (!baseUrl) return null;
  const model = overrides.model ?? given("");
  if (!model)
    throw new AgentError("model_not_configured", "set BELLJAR_MODEL (or --model) with the model URL");
  const keyFile = given("_API_KEY_FILE");
  const apiKey = keyFile ? readFileSync(keyFile, "utf8").trim() : given("_API_KEY");
  const timeoutMs = Number(given("_TIMEOUT_MS") ?? DEFAULT_TIMEOUT_MS);
  if (!(Number.isSafeInteger(timeoutMs) && timeoutMs > 0))
    throw new AgentError("model_not_configured", "BELLJAR_MODEL_TIMEOUT_MS must be a positive integer");
  return createOpenAICompatibleModel({ baseUrl, model, apiKey, timeoutMs });
}
