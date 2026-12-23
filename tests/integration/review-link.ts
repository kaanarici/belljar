// SPDX-License-Identifier: Apache-2.0
import { expect } from "bun:test";

/** Someone with the review link open: a live connection, and input sent the way the page sends it. */
export async function openReviewLink(link: string) {
  const url = new URL(link);
  const base = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  const authorization = `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}`;
  const leave = new AbortController();
  const stream = await fetch(`${base}/stream`, { headers: { authorization }, signal: leave.signal });
  expect(stream.status).toBe(200);
  const send = async (event: object) =>
    (
      await fetch(`${base}/input`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(event),
      })
    ).status;
  return { send, leave: () => leave.abort() };
}
