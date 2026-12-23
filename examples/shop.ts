// SPDX-License-Identifier: Apache-2.0
// The practice shop of the guides: `bun run shop`. Every sample runs against it as it is written, for a reader and
// in CI. It forgets everything when it stops.

const PASSWORD = "correct horse 9";
const GOODS = [
  { id: "lamp", name: "Desk lamp", price: 49 },
  { id: "chair", name: "Chair", price: 120 },
  { id: "notebook", name: "Notebook", price: 4 },
];
const NAV = `<nav><a href="/">Shop</a> <a href="/order">Order</a> <a href="/account">Account</a> <a href="/files">Files</a></nav>`;

const page = (title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>${NAV}<main><h1>${title}</h1>${body}</main></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
const goTo = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { location, ...headers } });
/** What a visitor typed goes into a page as text. */
const plain = (value: unknown) =>
  String(value ?? "").replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const lengthOf = (given: unknown) => (given instanceof File ? given.size : 0);

const FORMS: Record<string, string> = {
  "/order": `<form method="post"><label>Name <input name="name"></label>
    <label>Item <select name="item">${GOODS.map(({ id, name }) => `<option value="${id}">${name}</option>`).join("")}</select></label>
    <button>Send</button></form>`,
  "/login": `<form method="post"><label>User <input name="user" autofocus></label>
    <label>Password <input name="password" type="password"></label><button>Sign in</button></form>`,
  "/pay": `<p>Desk lamp, $49.</p><form method="post"><button>Pay</button></form>`,
  "/files": `<form method="post" enctype="multipart/form-data"><label>Resume <input type="file" name="file"></label>
    <button>Upload</button></form><p><a href="/report.csv">Get CSV</a></p>`,
};

const TITLES: Record<string, string> = {
  "/order": "Order",
  "/login": "Sign in",
  "/pay": "Pay",
  "/files": "Files",
};
/** Things to drag, choose and be asked about. */
const BOARD = `<ul><li draggable="true" id="card">Write tests</li></ul><ul id="done" style="min-height:60px">Done:</ul>
  <label>Toppings <select multiple><option>Ham</option><option>Cheese</option><option>Olives</option></select></label>
  <button id="clear">Clear the board</button>
  <script>
    const [card, done, clear] = ["card", "done", "clear"].map((id) => document.getElementById(id));
    done.ondragover = (event) => event.preventDefault();
    done.ondrop = () => done.append(card);
    clear.onclick = () => { if (confirm("Clear the board?")) { card.remove(); clear.textContent = "Cleared"; } };
  </script>`;

/** What a form answers. */
async function answer(path: string, form: FormData): Promise<Response> {
  if (path === "/order")
    return page(`Thank you, ${plain(form.get("name"))}`, "<p>Your order is on its way.</p>");
  if (path === "/pay") return page("Paid", "<p>Thank you.</p>");
  if (path === "/files") {
    const file = form.get("file");
    const name = file instanceof File ? file.name : "nothing";
    return page(`Received ${plain(name)}`, `<p>${lengthOf(file)} bytes</p>`);
  }
  if (form.get("password") !== PASSWORD) return page("Wrong password", FORMS["/login"] ?? "");
  const user = encodeURIComponent(String(form.get("user")));
  return goTo("/account", { "set-cookie": `user=${user}; Path=/; HttpOnly; Max-Age=86400` });
}

export const startShop = (port = 0) =>
  Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname in FORMS) return answer(pathname, await request.formData());
      const [, user] = /(?:^|; )user=([^;]*)/.exec(request.headers.get("cookie") ?? "") ?? [];
      const form = FORMS[pathname];
      if (form) return page(TITLES[pathname] ?? "", form);
      if (pathname === "/board") return page("Board", BOARD);
      if (pathname === "/account")
        return user
          ? page(`Hello, ${plain(decodeURIComponent(user))}`, "<p>You are signed in.</p>")
          : goTo("/login");
      if (pathname === "/report.csv")
        return new Response("item,sold\nlamp,3\n", {
          headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="report.csv"' },
        });
      if (pathname !== "/") return new Response("Not found", { status: 404 });
      const rows = GOODS.map(({ id, name, price }) => `<li><a href="/item/${id}">${name}</a> $${price}</li>`);
      return page("Practice shop", `<ul>${rows.join("")}</ul>`);
    },
  });

if (import.meta.main) {
  const { port } = startShop(Number(process.env.PORT ?? 4000));
  console.log(
    `The practice shop is open at http://127.0.0.1:${port}. The password is "${PASSWORD}". Stop it with Ctrl+C.`,
  );
}
