# Where the sandbox ends

The [README](../README.md) says what a room protects. This page has the exact limits: what is let through, what is blocked although you may want it, and what the log does not show.

## Sites

- **A site is an origin or a host**, not the company behind it. Belljar does not see what a listed site forwards elsewhere.
- **WebSockets** reach the room's sites like any other request. The log has the address of each, but not its messages.
- **An address of this computer or its network** is reached only if that address itself is listed, and on a server only with `--private`. A name that merely resolves to one is refused.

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

An upload of more than some 200 MB is too large to be checked. It is not sent, and it closes the room. While an upload is checked, it takes some twelve times its size in memory.

## Chrome

- **Its own services** are off, including Safe Browsing, because they would contact Google.
- **An extension** may do in the browser of its room what its manifest asks for, and whoever has the link can use it. Its requests, and those that it changes, still pass the request gate afterwards, so it sees placeholders and never a secret. On macOS it may also read files of yours, so use extensions on Linux.
- **On macOS** Belljar puts no sandbox of its own around Chrome, and a program that leaves its process group keeps running after its room has ended, though without the browser.
