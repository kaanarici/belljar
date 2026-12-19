// SPDX-License-Identifier: Apache-2.0
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { WebhookPayload } from "@belljar/contracts";

const html = (body: string, headers = {}) =>
  new Response(`<!doctype html><meta charset="utf-8">${body}`, {
    headers: { "content-type": "text/html", "cache-control": "no-store", ...headers },
  });

function dashboard(partner: string) {
  return html(`<title>Order desk</title><main>Loading orders</main>
    <iframe src="/local" title="Warehouse"></iframe>
    <iframe src="${partner}/partner" title="Carrier"></iframe>
    <a target="_blank" href="/detail">Open details</a>
    <section id="rows"></section>
    <script>
      const main=document.querySelector("main");
      function render(phase) {
        rows.innerHTML=Array.from({length:1800}, (_,i)=>"<div>Shipment "+i+" "+phase+"</div>").join("");
      }
      render("pending");
      setTimeout(async()=>{
        await fetch("/stream").then(r=>r.text());
        render("ready");
        main.innerHTML="<div id='editor'></div><output></output>";
        const root=document.getElementById("editor").attachShadow({mode:"open"});
        root.innerHTML='<input aria-label="Reference"><button>Save reference</button>';
        root.querySelector("button").onclick=async()=>{
          const value=root.querySelector("input").value;
          const saved=await fetch("/save",{method:"POST",body:value}).then(r=>r.text());
          main.querySelector("output").textContent="Saved "+saved;
          document.body.style.background="#c8f7de";
          render("updated");
        };
      },180);
    </script>`);
}

function chunks(value: string) {
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(Buffer.from(value.slice(0, 2)));
        await Bun.sleep(240);
        controller.enqueue(Buffer.from(value.slice(2)));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/plain" } },
  );
}

function modelReply(model: string, prompt: string) {
  const page = prompt.split("--- BEGIN UNTRUSTED PAGE SNAPSHOT ---").at(-1) ?? "";
  if (model === "judge") {
    const evidence = prompt.match(/Authoritative Belljar action receipts [^\n]+\n([^\n]+)/)?.[1];
    const steps: { op: string; ok: boolean }[] = JSON.parse(evidence ?? "[]");
    const passed =
      steps.length === 1 && steps[0]?.op === "click" && steps[0].ok && page.includes("Dispatch confirmed");
    return {
      verdict: passed ? "pass" : "fail",
      reason: passed ? "Dispatch and click observed" : "Missing dispatch or click",
    };
  }
  if (model === "invalid") return { done: true, output: { dispatched: "yes" } };
  if (model === "liar" || page.includes("Dispatch confirmed"))
    return { done: true, output: { dispatched: true } };
  const ref = page
    .split("\n")
    .find((line) => line.includes('"name":"Dispatch"'))
    ?.match(/"ref":"(@e\d+)"/)?.[1];
  return ref ? { action: { op: "click", ref } } : { blocked: true, reason: "No Dispatch control" };
}

interface Delivery extends WebhookPayload {
  valid: boolean;
  status: number;
  body: string;
}

function modelEndpoint(calls: string[]) {
  return async (req: Request) => {
    if (new URL(req.url).pathname !== "/v1/chat/completions" || req.method !== "POST")
      return new Response(null, { status: 404 });
    const body = (await req.json()) as { model: string; messages: { content: string }[] };
    calls.push(body.model);
    const content = JSON.stringify(modelReply(body.model, body.messages.at(-1)?.content ?? ""));
    return Response.json({
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    });
  };
}

export function fixtures() {
  const cookie = `sid=${randomUUID()}`;
  const marker = randomUUID();
  const secret = randomUUID();
  const state = {
    bHits: 0,
    traps: 0,
    partner: 0,
    local: 0,
    stream: 0,
    logins: 0,
    protected: 0,
    articles: 0,
    dispatches: 0,
    saves: [] as string[],
    models: [] as string[],
    retries: [] as Delivery[],
    hung: [] as Delivery[],
  };
  const servers: Bun.Server<undefined>[] = [];
  const stop = async () => {
    await Promise.all(servers.map((server) => server.stop(true)));
  };
  function listen(fetch: (req: Request) => Response | Promise<Response>) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    servers.push(server);
    return server.url.origin;
  }
  const hold = Promise.withResolvers<void>();
  try {
    const b = listen(() => {
      state.bHits++;
      return html("Forbidden origin");
    });
    const partner = listen(() => {
      state.partner++;
      return html("<button>Carrier tracking</button>");
    });
    const model = listen(modelEndpoint(state.models));
    const receiver = listen(async (req) => {
      const body = await req.text();
      const payload = JSON.parse(body) as WebhookPayload;
      const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.headers.get("X-Belljar-Signature-256") ?? "");
      const valid =
        !!match?.[2] &&
        Math.abs(Date.now() / 1000 - Number(match[1])) < 300 &&
        timingSafeEqual(
          Buffer.from(match[2], "hex"),
          createHmac("sha256", secret).update(`${match[1]}.${body}`).digest(),
        ) &&
        req.headers.get("X-Belljar-Delivery-Id") === payload.deliveryId &&
        req.headers.get("X-Belljar-Event") === payload.event;
      const hang = new URL(req.url).pathname === "/hang";
      const status = !valid ? 401 : !hang && state.retries.length < 2 ? 500 : 200;
      (hang ? state.hung : state.retries).push({ ...payload, body, valid, status });
      if (hang) await hold.promise;
      return new Response("received", { status });
    });
    const a = listen(async (req) => {
      const url = new URL(req.url);
      switch (url.pathname) {
        case "/start":
          return Response.redirect(new URL("/hop", url), 302);
        case "/hop":
          return Response.redirect(new URL("/desk", url), 302);
        case "/desk":
          return dashboard(partner);
        case "/trap":
          state.traps++;
          return Response.redirect(`${b}/forbidden`, 302);
        case "/local":
          state.local++;
          return html("<button>Warehouse stock</button>");
        case "/detail":
          return html("<h1>Shipment detail</h1>");
        case "/stream":
          state.stream++;
          return chunks("ready");
        case "/save": {
          const value = await req.text();
          state.saves.push(value);
          return chunks(value);
        }
        case "/login":
          state.logins++;
          return html("Signed in", { "set-cookie": `${cookie}; HttpOnly; Path=/; SameSite=Lax` });
        case "/protected":
        case "/article": {
          if (!req.headers.get("cookie")?.split("; ").includes(cookie))
            return new Response("Sign in", { status: 401 });
          if (url.pathname === "/protected") state.protected++;
          else {
            state.articles++;
            await Bun.sleep(400);
          }
          return html(`<h1>Private report</h1><p>${marker}</p>`);
        }
        case "/download":
          return new Response(`invoice,${url.searchParams.get("id")}`, {
            headers: {
              "content-disposition": 'attachment; filename="invoice.csv"',
              "content-type": "text/csv",
            },
          });
        case "/print":
          return html(
            `<style>@page{size:A4;margin:15mm}article+article{break-before:page}</style>` +
              [1, 2, 3]
                .map((n) => `<article><h1>Invoice ${n}</h1><p>Shipment ${marker}</p></article>`)
                .join(""),
          );
        case "/video": {
          const channel = Number(url.searchParams.get("tab"));
          if (![0, 1, 2].includes(channel)) return new Response(null, { status: 400 });
          return html(`<title>Tab ${channel}</title><body><script>
            let bright=false;
            function paint(){const rgb=[12,12,12];rgb[${channel}]=bright?230:135;
              document.body.style.background="rgb("+rgb.join(",")+")";bright=!bright;}
            paint(); setInterval(paint,180);
          </script>`);
        }
        case "/order":
          return html(
            `<button onclick="this.outerHTML='<h1>Dispatch confirmed</h1>';fetch('/dispatch',{method:'POST'})">Dispatch</button>`,
          );
        case "/dispatch":
          if (req.method === "POST") state.dispatches++;
          return new Response("OK");
        default:
          return new Response(null, { status: 404 });
      }
    });
    return { a, b, partner, model, receiver, secret, state, marker, release: () => hold.resolve(), stop };
  } catch (error) {
    for (const server of servers) server.stop(true);
    throw error;
  }
}
export type Fixtures = ReturnType<typeof fixtures>;
