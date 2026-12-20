// Origin fixture with an independent effect ledger. Runs as its own process.
import { createHash } from "node:crypto";

type Effect = { kind: string; name?: string; bytes?: number; sha256?: string };
const ledger = new Map<string, Effect[]>();

const PAGE = `<!doctype html><title>P06 fixture</title>
<button id="inc" aria-label="Increment">Increment</button>
<input id="f" type="file" aria-label="Attachment">
<a href="/next" aria-label="Next">Next</a>
<script>
const sid = new URLSearchParams(location.search).get('sid');
window.__pending = Promise.resolve();
inc.onclick = () => { window.__pending = fetch('/effect?sid=' + sid + '&kind=click', { method: 'POST' }); };
f.onchange = () => { window.__pending = (async () => {
  const file = f.files[0];
  await fetch('/effect?sid=' + sid + '&kind=upload&name=' + encodeURIComponent(file.name), { method: 'POST', body: await file.arrayBuffer() });
})(); };
</script>`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const sid = url.searchParams.get("sid") ?? "";
    if (url.pathname === "/page") return new Response(PAGE, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/effect" && req.method === "POST") {
      const body = Buffer.from(await req.arrayBuffer());
      const kind = url.searchParams.get("kind") ?? "";
      const effect: Effect = { kind };
      if (kind === "upload") {
        effect.name = url.searchParams.get("name") ?? "";
        effect.bytes = body.length;
        effect.sha256 = createHash("sha256").update(body).digest("hex");
      }
      ledger.set(sid, [...(ledger.get(sid) ?? []), effect]);
      return new Response("ok");
    }
    if (url.pathname === "/ledger") return Response.json(ledger.get(sid) ?? []);
    return new Response("not found", { status: 404 });
  },
});
process.stdout.write(`READY ${server.port}\n`);
