# Logins

Passwords and codes that no agent sees, logins that last, and people who help out. The samples go below the line that opens the session in the [first sample](../README.md#1-read-a-page), with the practice shop running (`bun run shop`) and `PW="correct horse 9"` set.

## Secrets

`registerSecret(name, value, { allowedOrigins })` gives a value to the session, and steps use its name. It is filled only on `allowedOrigins`.

```ts
await session.registerSecret("pw", process.env.PW, { allowedOrigins: [shop] });
await session.goto(`${shop}/login`);
await session.act({ op: "fill", target: { name: "Password" }, secret: "pw" });
const { tree } = await session.snapshot();
const field = tree.split("\n").find((line) => line.includes("Password"));
console.log(field?.trim()); // textbox @e6 "Password" [val="[REDACTED]"]
const unset = session.registerSecret("key", process.env.NOT_SET, { allowedOrigins: [shop] });
await unset.catch((error) => console.log(error.message)); // invalid_secret: key is empty. Is its environment variable set?
```

- **Hidden** in snapshots, step receipts and traces, and covered in screenshots, [with these limits](../SECURITY.md#secrets-in-pictures).
- **Stopped** when a request would carry it to another origin, also URL-encoded or as base64. Encrypted, split or compressed copies are not recognised, so keep `allow` short. [Which copies are](../SECURITY.md#which-copies-of-a-secret-are-blocked).
- **Gone** with its session. A server keeps the value in memory until then.
- **One-time codes:** with `type: "totp"` and the base32 seed as its value, it fills the 6 digits of the moment.
- **To hear of a stopped request,** pass `createBrowser({ onExfilAttempt: (event) => ... })`. That works with Chrome on this machine.

In the shell and over MCP, [a file](AGENT-TOOLS.md#passwords) names the secrets.

## Stay signed in

A profile is a name for a saved login. `open({ profile: "acct" })` starts with its cookies and storage, and empty the first time. [The sample](../README.md#4-stay-signed-in) signs in once and saves.

- **What is saved:** cookies of every site in `allow`, or with `"*"` of the site the session is on; `allowedOrigins` names others. Page storage is saved for the site the session is on. What the login already had of other sites stays.
- **A blank page has nothing to save,** and `saveProfile()` says so.
- **A site can sign you out at any time.** When it matters, look at the page and not at `isNew`.

The name works the same everywhere. A login saved from the shell is there for an agent and for your code:

```bash
belljar browse open http://127.0.0.1:4000/login --profile shell --secrets-file secrets.json
belljar browse fill --name User ada
belljar browse fill --name Password --secret pw
belljar browse click --name "Sign in"
belljar browse save-profile
belljar browse close
belljar open http://127.0.0.1:4000/account --profile shell
```

```text
...
Saved the login of http://127.0.0.1:4000 as "shell"...
...
  h1 "Hello, ada"
...
```

Over MCP, `browser_open` takes `"profile"` and `browser_save_profile` saves it.

**Where they are.** Without a server, encrypted in `~/.belljar/profiles`, with the key beside them in `master.key`, both readable only by your user. That protects a login someone copies, [not a stolen laptop](../SECURITY.md#the-key-of-saved-logins). `BELLJAR_PROFILE_KEY` (32 bytes, hex or base64) keeps the key elsewhere, and `BELLJAR_PROFILE_DIR` names another folder, which has to exist. The shell, Python and Go share a private server that keeps what it was started with: they refuse to open a session when yours differ, and say how to go on. [A server keeps its own](DEPLOYMENT.md#saved-logins).

## Let a person sign in once

For a login with a second factor, or a password you don't have. The first run prints a link where a person signs in, and later runs need nobody:

```ts
await using mine = await browser.open({ allow: [shop], profile: "by-hand" });
if (mine.profile?.isNew) {
  await mine.goto(`${shop}/login`);
  await mine.withHumanControl(async ({ url }) => {
    console.log(`Sign in at ${url} then press Enter here`); // Sign in at http://127.0.0.1:... then press Enter here
    for await (const _ of console) break;
    return "resume";
  });
  await mine.saveProfile();
}
await mine.goto(`${shop}/account`);
console.log((await mine.act({ op: "extract", selector: "h1" })).value); // Hello, ada
```

## Ask a person

`withHumanControl()` pauses the agent, gives your callback a link to the live page, and goes on only when the callback returns `"resume"`. [The sample](../README.md#8-ask-a-person) prints the link. An app sends it privately, and never logs it.

```ts
const decision = await session.withHumanControl(async ({ expiresAtMs }) => {
  console.log(expiresAtMs > Date.now()); // true
  return "cancel";
});
console.log(decision); // cancel
await session.act({ op: "reload" }).catch((error) => console.log(error.reason)); // controller_busy
```

- **After anything but `"resume"`** the session stays paused, and every step is refused with `controller_busy`. Call `withHumanControl()` again to go on, with whatever the person had typed still there, or close the session.
- **The person has 5 minutes** unless you pass `{ ttlMs }`, and the session lives at least that long, up to 24 hours from when it opened or the limit of the server. A review that doesn't fit is refused before there is a link.
- **One link for each person.** People who share one share its control.
- **It holds a model to the person's answer, not your own code.** Your callback speaks for the person, `handoff().resume(undefined, { reviewed: true })` overrides them, and code with the session's credentials can copy its login. Give a model steps or MCP tools, not the session.

**Over MCP** there is no app in between. `browser_yield` returns the link, and `resume` works only after the person pressed **Return control** (**Resume** on a session of this machine). The model sees that link: if it also has a shell or can send HTTP requests, it can press the button itself. Then use `withHumanControl()` in your own app.

**In the shell,** `belljar browse handoff` only pauses, without a link. `belljar browse resume` takes control back and prints the page; it needs `--reviewed` when somebody wrote and left without returning control. `belljar browse stop` stops every writer at once.

Steps, a raw CDP owner and a person in a live view share one turn, so only one of them acts at a time. `openLiveView()` alone shows the page and pauses nobody.
