# Where the sandbox ends

The [README](../README.md) says what a room protects. This page has the exact limits: what is let through, what is blocked although you may want it, and what the log does not show.

## Files

- **What a room leaves in its folder** is the work of an agent. Belljar runs none of it outside the sandbox, but you may: a script, a Git hook, or the settings of an editor or a build tool. Read them first, as you would a stranger's.
- **Commands in the folder**, such as an active virtual environment or `node_modules/.bin` on your `PATH`, are read-only in the room with everything next to them. Otherwise a program could replace one that your shell runs next. This does not cover what you activate only after the command in the room has begun.
- **Belljar does not read `.env`** or other settings from the folder. Export the variables that `--secret` names.

## Sites

- **A site is an origin or a host**, not the company behind it. Belljar does not see what a listed site forwards elsewhere.
- **WebSockets** reach the room's sites like any other request. The log has the address of each, but not its messages. Chrome does not let Belljar hold back a message: once all `requests` are used, one more can leave before the room's network is cut off.
- **An address of this computer or its network** is reached only if that address itself is listed, and on a server only with `--private`. This includes a public name that leads to one, because whoever owns it can change where it leads. A name that cannot be public is enough by itself, if exactly that name is listed: one without a dot, or one that ends in `.internal`, `.local`, `.test` or `.home.arpa`. A site on a public address of this computer has to be listed by its name: `"*"` does not include it, because a firewall does not see what a computer sends to itself.

## Secrets

- **A secret goes into a field by the field's name**, and only if there is nothing else in the field. If a form has a file whose bytes Chrome does not report, the placeholder is sent.
- **A site that shows a secret back** shows it to the page, and so to the agent. Belljar removes it from what the DevTools protocol returns, in its usual encodings, but not from pictures.
- **If a request can name its own fields**, as with GraphQL, a program can have a value that it calls a password stored as a comment. For such a site, let a person sign in with `belljar show`, and `--login` keeps it.
- **HttpOnly cookies** are hidden from programs in the room. Whoever has the link of a server's room can read them, to save the state of its browser.

## The log

- **A write without a logged status** may or may not have arrived. A read has a second line only if it failed.
- **The text of a response** is logged for writes, up to 2,000 characters, if Chrome still has it. If the page is closed right away, it is missing.
- **A request that Chrome answers from its cache** is logged like any other.
- **Chrome checks on its own** now and then whether the script of a service worker has changed. These requests are not in the log.

## Size

Playwright gives a browser no more than 50 MB of files, unless it is told that both are on the same computer. A script in the room can do that:

```ts
const browser = await chromium.connectOverCDP(process.env.BROWSER!, { isLocal: true });
```

Chrome then does not report the bytes of the file, so a form with it gets no secrets.

An upload of more than some 200 MB is too large to be checked. It is not sent, and it closes the room. While an upload is checked, it takes some twelve times its size in memory.

## Chrome

- **Its own services** are off, including Safe Browsing, because they would contact Google.
- **An extension** may do in the browser of its room what its manifest asks for, and whoever has the link can use it. Its requests, and those that it changes, still pass the request gate afterwards, so it sees placeholders and never a secret. On macOS it may also read files of yours, so use extensions on Linux.
- **On macOS** Belljar puts no sandbox of its own around Chrome, and a program that leaves its process group keeps running after its room has ended, though without the browser.
