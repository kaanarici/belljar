// Independent destination: a separate process that applies effects and logs the arrival of the first byte of each.
// usage: bun dest.ts <port> <ledgerFile>
import { appendFileSync } from "node:fs";
import { now } from "./s3";

const [port, ledger] = process.argv.slice(2);
const count = new Map<string, number>();
let buf: string[] = [];
const flush = () => {
  if (buf.length) appendFileSync(ledger, `${buf.join("\n")}\n`);
  buf = [];
};
setInterval(flush, 200);

Bun.listen<{ acc: string; t: number }>({
  hostname: "127.0.0.1",
  port: Number(port),
  socket: {
    open(s) {
      s.data = { acc: "", t: 0 };
    },
    data(s, chunk) {
      const t = now();
      if (!s.data.acc) s.data.t = t;
      s.data.acc += chunk.toString();
      for (let i = s.data.acc.indexOf("\n"); i >= 0; i = s.data.acc.indexOf("\n")) {
        const line = s.data.acc.slice(0, i);
        s.data.acc = s.data.acc.slice(i + 1);
        if (line === "FLUSH") {
          flush();
          s.write("FLUSHED\n");
          continue;
        }
        const [, key, digest, from] = line.split(" ");
        const n = (count.get(key) ?? 0) + 1;
        count.set(key, n);
        buf.push(JSON.stringify({ key, digest, from, n, tFirstByte: s.data.t }));
        s.write(`OK ${key} ${n}\n`);
        s.data.t = t;
      }
    },
  },
});
console.log("dest ready");
