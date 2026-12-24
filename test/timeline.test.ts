// SPDX-License-Identifier: Apache-2.0
// What the player of a recording is given to show.
import { expect, test } from "bun:test";
import { timeline } from "../src/browser/timeline.ts";
import { parseLog } from "../src/storage/request-log.ts";

const LOG = `
{"at":"2026-12-24T10:00:00.000Z","room":"opened","url":"https://shop.example/"}
{"at":"2026-12-24T10:00:01.000Z","n":1,"method":"GET","url":"https://shop.example/list?page=2"}
{"at":"2026-12-24T10:00:02.000Z","n":2,"method":"POST","url":"https://shop.example/order","body":"2 lamps"}
{"at":"2026-12-24T10:00:03.000Z","n":2,"status":200}
{"at":"2026-12-24T10:00:03.100Z","n":2,"text":"out of stock"}
{"at":"2026-12-24T10:00:04.000Z","n":3,"method":"SOCKET","url":"wss://shop.example/live"}
{"at":"2026-12-24T10:00:05.000Z","refused":"GET https://ads.example/x","why":"not a site of this room"}
{"at":"2026-12-24T10:00:06.000Z","person":"took over"}
{"at":"2026-12-24T10:00:06.900Z","room":"closing","why":"its minutes are over"}
{"at":"2026-12-24T10:00:07.000Z","room":"closed","why":"its minutes are over"}
{"at":"2026-12-24T10:00:0`;

test("a row for each thing that happened, with what came of it", () => {
  const rows = timeline(parseLog(LOG)).map(({ kind, what, about, status }) =>
    [kind, what, about, status].join(" | "),
  );
  expect(rows).toEqual([
    "note | Room | opened shop.example/ | ",
    "read | GET | shop.example/list?… | ",
    "write | POST | shop.example/order | 200",
    "read | SOCKET | shop.example/live | ",
    "refused | Refused | ads.example/x | ",
    "note | Person | took over | ",
    "note | Room | closed its minutes are over | ",
  ]);
});

test("a site that said no with a 200 is told by its words", () => {
  const order = timeline(parseLog(LOG)).find(({ kind }) => kind === "write");
  expect(order?.details).toBe("https://shop.example/order\n\n2 lamps\n\nout of stock");
});
