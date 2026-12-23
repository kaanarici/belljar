# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue:

- Use GitHub's private vulnerability reporting ("Report a vulnerability" on the repository's Security tab), or
- Email security@peel.sh with reproduction steps, the affected component and commit, and the impact.

Belljar is maintained by a small team. We aim to acknowledge reports within 3 business days and to send a triage assessment and a fix plan within 10 business days. We will credit reporters in the advisory unless you ask us not to.

We won't pursue legal action against good-faith research that stays within this policy, avoids privacy violations and service disruption, and gives us reasonable time to fix the issue before disclosure.

## Supported versions

| Version          | Supported |
| ---------------- | --------- |
| `0.1.x` / `main` | Yes       |

## Scope

### In scope

- **Egress policy and SSRF bypass**: reaching disallowed origins, private, loopback, link-local or cloud-metadata (`169.254.169.254`) addresses, IPv4-mapped IPv6 tricks, DNS rebinding, or off-site redirects that escape the policy.
- **Firecracker guest-to-host boundary**: escaping a microVM to the host through Belljar-owned code, including the vsock egress broker and control channel, guest `init.c`, the `netns_tap` network namespace and `nftables` rules, and the host DNS policy proxy.
- **Token scoping and lifecycle fencing**: using a `control`, `observer`, `live_view` or `handoff` token outside its scope; reusing a stale generation; access after revocation or expiry; timing leaks in token comparison.
- **Cross-session isolation and CDP bridge containment**: reaching another session's targets, downloads or storage, bypassing CDP method restrictions, or leaking host environment secrets into browser processes or receipts.
- **Encrypted profiles**: bypassing the `EncryptedProfileStore` AES-256-GCM AAD binding (`principalId`, `profileId`, `version`, `allowedOrigins`), cross-tenant decryption, version-check bypass, or plaintext on disk. The [key file](#the-key-of-saved-logins) has limits.
- **Redaction**: auth headers, cookies, tokens, OAuth query parameters or URL fragments appearing unredacted in receipts, snapshots, signed receipts, or handoff pages.
- **Secret tripwire**: a [copy of a registered secret](#which-copies-of-a-secret-are-blocked) reaching an origin it isn't scoped to without being blocked.
- **Secrets in pictures**: a registered secret that can be read in a screenshot Belljar gives an agent, outside the limits [below](#secrets-in-pictures).

### Out of scope

- Secrets that leave in a form the tripwire [doesn't claim to detect](#which-copies-of-a-secret-are-blocked). The tripwire is defense in depth; the egress allow-list is the containment.
- Isolation between sessions on the local Chrome backend. Local sessions are separate processes on one host, not a multi-tenant boundary; use Firecracker for that.
- Google Chrome, V8 or Blink vulnerabilities (report them to the Chrome security team).
- Linux kernel, KVM or Firecracker VMM vulnerabilities (report them upstream).
- Sites blocking or challenging Belljar sessions (403/429, CAPTCHAs, bot checks). Belljar does not solve or bypass challenges.

## Which copies of a secret are blocked

A request to an origin the secret isn't scoped to is refused when Belljar finds a copy of the secret in its URL, a header or its body. TOTP seeds and recently filled TOTP codes count as secrets. A copy is anything these steps can produce, in this order:

1. **Text.** The secret itself, or the secret as written by `encodeURIComponent`, `encodeURI`, `escape`, `URLSearchParams`, a form, a URL's path, query or fragment, or `JSON.stringify`. The bytes may be UTF-8, windows-1252 (including the `&#1087;` a form writes for a letter that charset lacks) or, from `btoa`, Latin-1. It may also be `JSON.stringify` text in a URL's path. Line breaks may be CR LF, LF or removed, tabs may be removed with them, and spaces at the ends, beside line breaks or repeated in the middle may be gone, as long as six characters are left.
2. **At most one re-encoding of that text.** Base64 or base64url, with or without padding, alone or inside longer encoded text such as `user:password`; or hex in either case.
3. **Escapes.** All of it escaped by any of the writers in step 1, any number of times over. Or any of its characters as a percent-escape (`%2B`, `%u002B`) or a JSON string escape (`\/`, `\u002B`), and the characters of that escape escaped once more. What stands before or after the copy makes no difference.

The same search replaces copies by `[REDACTED:<name>]` in what a session tells you about its pages: receipts, snapshots, tab titles and addresses, events and traces. There it also covers what somebody still reads as the secret, as long as six characters are left: in other capitals, with spaces, dashes, line breaks, table cells or characters nobody sees in it, cut off by an ellipsis, or spread over several texts, lines or fields that hold nothing else, such as a field for each digit. It doesn't cover other marks in between (`4111.1111`), a code of less than 12 digits inside a longer number, a secret spread over the names of controls or the properties of an object, a secret that `eval` or an API returns as a number, or the file name of a download, which you need as it is. In a receipt of a request Chrome reported, a header value that may hold part of a secret is left out altogether. A request is also refused when its body can't be read, or when a header holds what looks like the rest of a copy and Chrome doesn't say what was there.

Backslashes don't count when looking for a copy, since JSON adds and removes them. So text that has the secret with more backslashes than it should is also blocked.

Not covered:

- **Single characters escaped more than twice over,** or twice on top of `escape`. Most are still found, but not all. No ordinary writer does this.
- **JSON inside JSON in a URL's path.** The path turns backslashes into slashes, which are looked for only as one round of JSON writes them.
- **A copy stretched over more than 64 KB,** or over more than 16 times its secret's length if that is more. It may be missed where the body arrives in pieces.
- **A header sent over `https` that Chrome hasn't reported in full.** Chrome's first report leaves out each header byte that isn't valid UTF-8, with up to three characters after it. The full report normally comes within milliseconds. It never comes for a request made as its page is left, and a page can push it out by sending about a megabyte of long addresses at once. Belljar then refuses a header that still shows at least four characters of what would be left of a copy. So a script that puts such a byte in front can still get these secrets out whole: any of six characters, TOTP codes included; and, at any length, some that hold `%` or `\`, or whose accented letters are sent as single bytes.
- **Two requests that Chrome makes itself and shows to nobody.** After a click on it, a page can have Chrome fetch the manifest of an app to install (`navigator.install`), or start a sign-in in `active` mode (`navigator.credentials.get`), at an address the page names. Only the allow-list holds for these.
- **The request's method.** A script can make one up, and it isn't searched.
- **Anything sent before the first secret counts as on.** That is when `registerSecret` returns. A request already on its way by then isn't searched either, nor is the address it is redirected to, nor one that the page has put off with `fetchLater`. A WebSocket opened before then can still connect up to a second later, because Chrome queues them. Shared and service workers that were already running are closed by then, and so are popups that hadn't loaded a page of their own, whatever their address says, because Chrome may never pause them. Pages that Chrome kept for going back to are let go, and load again. Register a secret before opening a page that may know it.
- **A secret in a URL's path that holds `/../` or `/./`.** The browser resolves those, and drops part of the secret, before it sends the address.
- **Short secrets with repeated spaces.** `ab    c` shown on a page reads `ab c`, which is too short to look for: it would match ordinary text.
- **Any other change by page script:** a secret that is encrypted, compressed, hashed, reversed, changed in case (a hostname is always lowercased), cut into pieces, encoded twice (base64 of base64), or written in another charset, alphabet or notation (UTF-16, base32, line-wrapped base64, HTML entities other than a form's).

A script that sets out to disguise a secret can always do so. Only fill a secret on a page you trust with it, and keep the egress allow-list short.

## Secrets in pictures

Screenshots from the SDK, CLI, MCP and raw CDP have a striped box over each line of text and each field where a registered secret, or a current one-time code, can be read. Belljar finds the places in Chrome's own layout, on the host. The secret is not sent into the page to look for it. The box is painted on the finished picture, so the page can't detect or remove it and a person watching sees no change.

- **Covered**: fields, a password made visible, text in any case, grouped or split over elements, generated text, SVG text, open and closed shadow roots, frames of any site, and scrolled, clipped, zoomed and full-page pictures. If something moves while the picture is taken, its whole path is covered.
- **Canvas**: a canvas can't be searched. While its document holds a secret in its text or in a field, even one that shows dots, the canvas is covered too, except where something opaque lies on it.
- **Refused**: if the page can't be searched or the picture can't be painted over, there is no picture and the error says why. The same goes for a picture that is not there within 30 seconds. A JPEG or WebP can't be painted over, so raw CDP gets a refusal for one that would show a secret. A frame that doesn't answer is covered whole.
- **Recordings** leave out every picture taken while a secret can be read; the video holds the picture before it. If the page or Chrome does not answer within 5 seconds, that picture is left out too, and a stop waits no longer than that. `gaps` in the manifest says from when to when pictures are missing, and whether a secret was shown (`secret_shown`) or nobody could tell (`page_unanswered`). A raw CDP driver gets no screencast in a session with secrets.

What can still be read:

- Pixels Belljar can't search: images, video, embedded PDFs, and a canvas that still shows a secret after its document no longer holds it.
- Text in another order on screen than in the page, letters replaced by lookalikes or by a font, and parts of a secret, except the beginning of one before an ellipsis.
- A secret that is on screen for only a few frames, shorter than one search of the page. This is likeliest in a recording.
- A PDF of the page (`session.pdf()`, `belljar browse pdf`), and whatever a raw CDP owner reads from the page with its own code.
- The live view. It is for people and shows the page as it is, so don't give its link to an agent.

## The key of saved logins

`session.saveProfile()` encrypts cookies and storage before they reach the disk. If nobody gave a key, the first save makes one: `~/.belljar/profiles/master.key`, 32 random bytes, mode `0600`, in a folder only your user can open. It is never sent anywhere, never printed, and never replaced while logins are there. A login that doesn't open with the key is never overwritten either.

- **It protects** a login file that is copied, attached or backed up without the key, and one tenant's login from another's: a file moved to another name, version or tenant doesn't open.
- **It does not protect** against whoever can read your files: another program of your user, an administrator, a backup of the whole folder, or a stolen laptop without disk encryption. The key lies beside the data.
- **Whoever starts sessions as you can use your logins by name,** also an agent over MCP. It reaches only the sites its session may reach, so give `belljar mcp` an `--allow` list.
- **For more than that,** give the key from elsewhere with `BELLJAR_PROFILE_KEY` or a mounted `BELLJAR_PROFILE_KEY_FILE`. Then no key is written.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#threat-model-summary) for the data-lifetime table and the threat model.
