# Steps

How to read a page, name a control, take a step and know whether it worked. The samples go below the line that opens the session in the [first sample](../README.md#1-read-a-page), with the practice shop running (`bun run shop`).

Python, Go, `belljar browse act` and MCP take the same steps, as JSON.

## Reading a page

`snapshot()` returns the page as text, in the order a person reads it. Links, buttons and fields stay in their sentences, each with a ref such as `@e5`, which a step takes as its target.

```ts
await session.goto(shop);
const { tree } = await session.snapshot();
console.log(tree.split("\n").at(-1)?.trim()); // text "[Notebook @e7 /item/notebook] $4"
```

- **Popups come first:** an open dialog, menu, list, calendar or alert.
- **Addresses** on the page's own site leave the site out. Text of the page can't pass for a ref: there, `@e7` is written `\@e7`.
- **Long pages** are read from the screen on, up to 500 lines and controls. What is cut says so and how to get it, and the snapshot has `truncated: true`. `snapshot({ search: "refund" })` and `searchSnapshot(/refund/)` look through up to 10,000. `maxNodes` and `maxTextLength` raise the limits.
- **Only what changed:** a second `snapshot()` of the same document tells the difference to the one before. `diff: false` returns all of it.
- **Only controls:** `snapshot({ interactive: true, diff: false })` keeps the controls and what they are in. Use a full one to read messages. Each of the two views tracks its own differences.

In the shell these are `browse snapshot --search`, `--interactive` and `--diff`; over MCP, `search`, `interactive` and `diffOnly`.

## Naming a control

| Target                                | Example                                                    |
| ------------------------------------- | ---------------------------------------------------------- |
| Its name, and its role if several fit | `{ role: "button", name: "Send" }`, or `{ name: "Email" }` |
| A ref from the last snapshot          | `"@e7"`                                                    |
| A CSS selector                        | `"#total"`                                                 |
| A point in `session.screenshot()`     | `{ x: 420, y: 130 }`                                       |

**Names.** Some whole words of the name are enough, in any case: "Delete" finds "Delete account", but "OK" does not find "Book now". A control with exactly that name wins, and is waited for briefly before a partial match is taken. When several fit, the step is refused and lists them; `exact: true` asks for the whole name. `snapshot().find({ role, name })` follows the same rule.

**No snapshot is needed first.** The page is looked at when the step runs, for up to 3 seconds if the control is not there yet. A ref is good until the page changes, and an old one is refused rather than clicking something else.

## The steps

| Step                                | Fields                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `goto`, `reload`, `back`, `forward` | `url` for `goto`                                                                                                                |
| `click`                             | `target`, `button?` (`"right"`, `"middle"`), `count?` (2 is a double click), `modifiers?` (`["Shift"]`)                         |
| `hover`                             | `target`                                                                                                                        |
| `drag`                              | `target`, `to`                                                                                                                  |
| `fill`                              | `target`, and `value` or `secret`                                                                                               |
| `type`                              | `text` or `secret`, `target?` (without it, what has the focus), `delayMs?`                                                      |
| `press`                             | `key`, such as `"Enter"` or `"ControlOrMeta+a"`, and `target?`                                                                  |
| `select`                            | `target`, `value`: an option's value or label, or a list of them                                                                |
| `scroll`                            | `deltaY`, `deltaX` or `y`, and `target?`                                                                                        |
| `upload`                            | `target`, `files`: paths from `uploadFile()`                                                                                    |
| `waitFor`                           | `selector`, `text` or `networkIdle`                                                                                             |
| `extract`                           | `selector?`, `all?`, `schema?`: the text of what matches, and an error when nothing does. With `all` a list, which may be empty |
| `eval`                              | `fn`: JavaScript to run on the page                                                                                             |

A wrong field is refused by name before anything runs.

```ts
await session.goto(`${shop}/board`);
await session.act({ op: "drag", target: "#card", to: "#done" });
await session.act({ op: "select", target: { name: "Toppings" }, value: ["Ham", "Olives"] });
console.log(await session.extract("#done")); // Done:Write tests
```

`session.extract()` takes the `extract` step and hands you what it read: one text, all of them, or a value for each field, with `null` for a field that is not there.

```ts
await session.goto(shop);
console.log(await session.extract("main li a", { all: true }));
console.log(
  await session.extract({
    first: { selector: "main li" },
    link: { selector: "main li a", attr: "href" },
    sale: { selector: ".sale" },
  }),
);
```

```text
[ "Desk lamp", "Chair", "Notebook" ]
{
  first: "Desk lamp $49",
  link: "/item/lamp",
  sale: null,
}
```

It is `extract` in Python, with `all=True`. Go has `Extract` and `ExtractAll`, and takes fields as a step.

`drag` works for what the browser drags (HTML5 drag and drop) and for libraries that follow the mouse, such as dnd-kit. A place that is covered or gone is refused before anything is touched. For a point, `receipt.evidence.hit` says what was there. `reload` is refused on a page that answered a form, since Chrome would send the form again.

`run()` takes several steps with one receipt, and stops at the first that fails:

```ts
const receipt = await session.run([
  { op: "goto", url: `${shop}/order` },
  { op: "fill", target: { name: "Name" }, value: "Bo" },
  { op: "click", target: { name: "Send" } },
]);
console.log(receipt.steps.length, receipt.title); // 3 Thank you, Bo
```

## Did it work

`goto()`, `act()` and `run()` throw an `ActionRefusalError` when something surely didn't happen: no such control, a site the session may not reach, a paused session. The message says what to do next, `error.reason` is a code and `error.receipt` is the receipt. For a site that isn't allowed it is an `EgressRefusedError`, which one `catch` gets too. Python raises errors of the same names, Go returns an `*ActionRefusalError`, `belljar browse` exits with 1 and MCP answers `isError`.

| `effect`                         | What it means                                 | What to do                            |
| -------------------------------- | --------------------------------------------- | ------------------------------------- |
| `confirmed`                      | Belljar saw it work                           | Go on                                 |
| `partial`                        | Some of it was seen                           | Look at the page                      |
| `unverifiable`, `suspected_noop` | It was sent, and nothing shows that it worked | Look at the page before you repeat it |
| `refused`                        | It was not done                               | Read `error.reason`                   |

- **In the shell a step that was sent exits with 0,** also when nothing shows that it worked, or when a question it raised was answered no. A script that has to know reads `effect`: `belljar browse click --name Delete --json | jq -e '.receipt.effect == "confirmed"'`. Exit code 4 means that nobody can say whether it was done, as when no answer came. `belljar browse --help` lists them all.
- **To be told when an outcome is missing, name it.** `expect` takes `textContains` or `urlContains`:

  ```ts
  await session.goto(`${shop}/order`);
  const press = { op: "press", key: "Tab" } as const;
  await session.act(press, { expect: { textContains: "Thank you" } }).catch((e) => console.log(e.reason)); // expect_unmet
  ```

- **To show a receipt to somebody else,** `session.issueSignedReceipt()` signs it with your own Ed25519 key.
- **A loop that hands results to a model** passes `{ throwOnRefusal: false }` and gets every receipt back.
- **A page that answers 404 or 403 is a page.** `goto()` returns it, with its `status`.
- **A click that opens a tab** names it in `receipt.openedTab`. The session stays where it is until `session.switchTab(receipt.openedTab.targetId)`.

## How long it waits

- `goto()` waits up to 30 s for a page; `timeoutMs` changes that. When the time is up and the page can be used, it returns with `isLoading: true`, so one image that never comes stops nobody. When nothing came it throws.
- When a script holds the page, a step ends after 10 s, or its own `timeoutMs` if that is longer than 3 s, with the reason `page_not_responding`. The next `goto()` stops that script. A script that only takes long, while the page still answers, is waited for.

## Dialogs and PDFs

An `alert`, `confirm` or `prompt` never blocks. It is dismissed unless you say otherwise **before** the step that opens it:

```ts
await session.goto(`${shop}/board`);
await session.setDialogPolicy({ accept: true, once: true });
await session.act({ op: "click", target: { name: "Clear the board" } });
console.log((await session.dialogs()).map(({ message, handledAction }) => `${message} ${handledAction}`)[0]); // Clear the board? accepted
```

- `once` accepts only the next dialog, and only until the next step has ended, whether one opened or not. `"accept"` goes on accepting, and `promptText` answers a `prompt`. In the shell and over MCP, accepting is for the next one unless you add `--persist` or `persist: true`.
- A click whose only effect is an `alert` is `confirmed`. One that opens a `confirm` or `prompt` is not, because the default answer is no. That is no error: the click did what it was told, and `belljar browse` exits with 0.
- `beforeunload` is accepted, so that the session can leave a page.

`browser.open({ enablePdfViewer: false })` downloads a PDF address instead of showing it. `goto()` then ends as the download begins; [get the file](SESSIONS.md#files) with `waitForDownload()`.
