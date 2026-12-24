# Where the wall ends

The [README](../README.md) says what a room keeps in. This page is for whoever has to know exactly: what is let through unseen, what is stopped although you may want it, and what the record cannot say.

## Secrets

- **A site that shows a password it was given** has it hidden in any usual spelling, but not if it shows a part of it, or turns it round.
- **Another site** that shows a secret is not looked through: only the one the secret is for.
- **An answer that comes as a stream** (`text/event-stream` and lines of JSON) goes on as it comes and is not looked through. Nor is what comes over a WebSocket.
- **Any other answer of a site that has a secret** reaches the page in one piece, once it is complete. One that is itself a piece (status 206) does not reach it, unless it is a film or a picture.
- **A download** larger than 64 MB, or of a size the site does not say, is not looked through. A page of a site that has a secret cannot fetch that much itself, unless it is a film or a picture.
- **A site where each request names its own fields**, as with GraphQL, can be asked to put what is called a password into a comment. Let a person sign in there with `belljar show`, and `--login` keeps it.

## The record

- **A write without an answer** may or may not have arrived. A read has a second line only if it failed.
- **The text of an answer** is there as far as Chrome still has it, which it may not after very long answers. The record says where it is missing. A text in an old encoding that it does not name can have wrong letters.
- **A request that Chrome answers from its cache** stands there like any other.
- **A WebSocket** has two lines when it opens: one when a page asks for it, with the whole address, and one when the wall lets it through, whoever asked. A frame in a sandbox can be so quick that only the second is there, which has the site and not the whole address. What goes over it is written down as it leaves.
- **Chrome looks by itself** now and then whether the script of a service worker is new, which is not in the record, and fetches a film in pieces, which stands there once. Both only read.

## Reading only

`--read-only` goes by the method of a request, so a site that changes something on a GET still does. Pages in such a room have no WebSockets. A program that goes out of its way can still open one on a site that takes them over HTTP/2; the record shows it.

## Size

An upload of more than some 200 MB cannot be looked through before it leaves, and closes the room. For a moment one takes some twelve times its size in memory.

## Chrome

- **Its own services** are off, its list of dangerous sites among them: what would talk to its maker stays in the room.
- **An extension** may do in the browser of its room what its manifest asks for, such as read the values of cookies, and whoever has the link can use it. What it or a page sends still passes the door, which comes after it: it sees stand-ins, never a secret. On macOS it may also read files of yours, so use extensions on Linux.
- **On macOS** it has no box of its own, and a program that leaves its process group outlives its room, though without the browser.
