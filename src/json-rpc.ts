// SPDX-License-Identifier: Apache-2.0
// JSON-RPC 2.0 on stdin and stdout, a message a line. A line that is wrong gets an answer that says so, and the next one
// is read all the same.

type Id = number | string;
export interface Call {
  /** None for a notification, which gets no answer. */
  readonly id?: Id;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const UNKNOWN_METHOD = -32601;
const INVALID_PARAMS = -32602;

const say = (id: Id | null, message: object) =>
  void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n`);
const sayError = (id: Id | null, code: number, message: string) => say(id, { error: { code, message } });

/** Undefined, and an answer that says why, if a line is no call. */
function parseCall(line: string): Call | undefined {
  let message: Partial<Call> | null;
  try {
    message = JSON.parse(line);
  } catch (error) {
    sayError(null, PARSE_ERROR, `Not JSON: ${(error as Error).message}`);
    return undefined;
  }
  const { id, method, params } = message ?? {};
  if (typeof method !== "string") {
    sayError(id ?? null, INVALID_REQUEST, "A call has a method");
    return undefined;
  }
  return { id, method, params: params && typeof params === "object" ? params : {} };
}

/** Answers calls until the input ends, several at once. `answer` gives undefined for a method that it does not know. */
export async function serveCalls(answer: (call: Call) => Promise<object | undefined>): Promise<void> {
  for await (const line of console) {
    if (!line.trim()) continue;
    const call = parseCall(line);
    if (!call) continue;
    const { id, method } = call;
    void answer(call).then(
      (result) => {
        if (id === undefined) return;
        if (result) say(id, { result });
        else sayError(id, UNKNOWN_METHOD, `No method ${method}`);
      },
      (error) => id !== undefined && sayError(id, INVALID_PARAMS, error.message),
    );
  }
}
