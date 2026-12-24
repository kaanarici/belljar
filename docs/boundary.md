# Where the sandbox ends

The [README](../README.md) says what a room keeps in. This page is for whoever has to know exactly: what is let through, what is stopped although you may want it, and what the log cannot say.

## Sites

- **A site is an origin or a host**, not an owner. What a listed site forwards elsewhere is out of sight.
- **WebSockets** reach the room's sites like any other request. The log has where each goes, and not what is said over it.
- **An address of this computer or its network** is reached only if it is listed as such, and on a server only with `--private`. A name that merely leads there is refused.

## Secrets

- **A secret goes into a field by the field's name**, and only if there is nothing else in the field. A form with a file that Chrome does not give the bytes of gets the placeholder.
- **A site that shows a secret back** shows it to the page, and so to the agent. Belljar takes it out of what Chrome's own commands say, in its usual spellings, and not out of pictures.
- **A site where each request names its own fields**, as with GraphQL, can be asked to put what is called a password into a comment. Let a person sign in there with `belljar show`, and `--login` keeps it.
- **HttpOnly cookies** are hidden from programs in the room. Whoever has the link of a server's room can read them, to save the state of its browser.

## The log

- **A write without an answer** may or may not have arrived. A read has a second line only if it failed.
- **The text of an answer** is there for writes, up to 2,000 characters, if Chrome still has it. A page that is closed at once leaves none.
- **A request that Chrome answers from its cache** stands there like any other.
- **Chrome looks by itself** now and then whether the script of a service worker is new, which is not in the log.

## Size

An upload of more than some 200 MB cannot be checked before it leaves, and closes the room. For a moment one takes some twelve times its size in memory.

## Chrome

- **Its own services** are off, its list of dangerous sites among them: what would talk to its maker stays in the room.
- **An extension** may do in the browser of its room what its manifest asks for, and whoever has the link can use it. What it or a page sends still passes the request gate, which comes after it: it sees placeholders, never a secret. On macOS it may also read files of yours, so use extensions on Linux.
- **On macOS** it has no sandbox of ours, and a program that leaves its process group outlives its room, though without the browser.
