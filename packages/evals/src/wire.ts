// SPDX-License-Identifier: Apache-2.0
// Small HTTP, SSE and CDP clients: what an outside viewer or driver would send.

export const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

export const post = (url: string, token: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

export const isJpeg = (bytes: Uint8Array) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

type StreamReader = ReadableStreamDefaultReader<Uint8Array>;

/** Opens a live view stream and returns its first JPEG frame, leaving the stream open. */
export async function firstFrame(
  url: string,
  token: string,
): Promise<{ frame: Buffer; reader: StreamReader }> {
  const res = await fetch(url, bearer(token));
  if (!res.ok || !res.body) throw new Error(`live stream answered ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error("live stream ended before a frame");
    received += decoder.decode(value, { stream: true });
    const event = /^data: (.*)\n\n/m.exec(received);
    if (event?.[1]) return { frame: Buffer.from(JSON.parse(event[1]).data, "base64"), reader };
  }
}

/** Whether the stream ends within a second and a half. */
export async function streamEnds(reader: StreamReader): Promise<boolean> {
  const late = new Promise<{ done: undefined }>((resolve) => setTimeout(resolve, 1_500, { done: undefined }));
  for (;;) {
    const { done } = await Promise.race([reader.read(), late]);
    if (done !== false) return done === true;
  }
}

export interface CdpClient {
  /** Rejects with the CDP error code and message. */
  send(method: string, params?: object): Promise<unknown>;
  /** The close code, once the socket closes. */
  closed: Promise<number>;
}

export async function openCdp(url: string, token?: string): Promise<CdpClient> {
  type HeaderSocket = new (url: string, options: object) => WebSocket;
  const ws = new (WebSocket as unknown as HeaderSocket)(url, token ? bearer(token) : {});
  const waiting = new Map<number, PromiseWithResolvers<unknown>>();
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  ws.onopen = () => opened.resolve();
  ws.onerror = () => opened.reject(new Error("WebSocket refused"));
  ws.onclose = (event) => closed.resolve(event.code);
  ws.onmessage = (event) => {
    const { id, result, error } = JSON.parse(String(event.data));
    if (error) waiting.get(id)?.reject(new Error(`${error.code} ${error.message}`));
    else waiting.get(id)?.resolve(result);
  };
  await opened.promise;
  return {
    closed: closed.promise,
    send(method, params = {}) {
      const id = waiting.size + 1;
      const reply = Promise.withResolvers<unknown>();
      waiting.set(id, reply);
      ws.send(JSON.stringify({ id, method, params }));
      return reply.promise;
    },
  };
}
