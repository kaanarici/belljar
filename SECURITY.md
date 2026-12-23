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
- **Secret tripwire**: a registered secret, or its URL-encoded, double-URL-encoded, base64 or base64url form, reaching an origin it isn't scoped to without being blocked.

- **Secrets in pictures**: a registered secret that can be read in a screenshot Belljar gives an agent, outside the limits [below](#secrets-in-pictures).

### Out of scope

- Secrets that leave in a form the tripwire doesn't claim to detect (encrypted, compressed, split across requests, or otherwise transformed by page script). The tripwire is defense in depth; the egress allow-list is the containment.
- Isolation between sessions on the local Chrome backend. Local sessions are separate processes on one host, not a multi-tenant boundary; use Firecracker for that.
- Google Chrome, V8 or Blink vulnerabilities (report them to the Chrome security team).
- Linux kernel, KVM or Firecracker VMM vulnerabilities (report them upstream).
- Sites blocking or challenging Belljar sessions (403/429, CAPTCHAs, bot checks). Belljar does not solve or bypass challenges.

## Secrets in pictures

Screenshots from the SDK, CLI, MCP and raw CDP have a striped box over each line of text and each field where a registered secret, or a current one-time code, can be read. Belljar finds the places in Chrome's own layout, on the host. The secret is not sent into the page to look for it. The box is painted on the finished picture, so the page can't detect or remove it and a person watching sees no change.

- **Covered**: fields, a password made visible, text in any case, grouped or split over elements, generated text, SVG text, open and closed shadow roots, frames of any site, and scrolled, clipped, zoomed and full-page pictures. If something moves while the picture is taken, its whole path is covered.
- **Canvas**: a canvas can't be searched. While its document holds a secret in its text or in a field, even one that shows dots, the canvas is covered too, except where something opaque lies on it.
- **Refused**: if the page can't be searched or the picture can't be painted over, there is no picture and the error says why. A JPEG or WebP can't be painted over, so raw CDP gets a refusal for one that would show a secret. A frame that doesn't answer is covered whole.
- **Recordings** leave out every picture taken while a secret can be read; the video holds the picture before it. A raw CDP driver gets no screencast in a session with secrets.

What can still be read:

- Pixels Belljar can't search: images, video, embedded PDFs, and a canvas that still shows a secret after its document no longer holds it.
- Text in another order on screen than in the page, letters replaced by lookalikes or by a font, and parts of a secret, except the beginning of one before an ellipsis.
- A secret that is on screen for only a few frames, shorter than one search of the page. This is likeliest in a recording.
- A PDF of the page (`session.pdf()`, `belljar browse pdf`), and whatever a raw CDP owner reads from the page with its own code.
- The live view. It is for people and shows the page as it is, so don't give its link to an agent.

## The key of saved logins

`session.saveProfile()` encrypts cookies and storage before they reach the disk. If nobody gave a key, the first save makes one: `~/.belljar/profiles/master.key`, 32 random bytes, mode `0600`, in a folder only your user can open. It is never sent anywhere, never printed, and never replaced while logins are there.

- **It protects** a login file that is copied, attached or backed up without the key, and one tenant's login from another's: a file moved to another name, version or tenant doesn't open.
- **It does not protect** against whoever can read your files: another program of your user, an administrator, a backup of the whole folder, or a stolen laptop without disk encryption. The key lies beside the data.
- **Whoever starts sessions as you can use your logins by name,** also an agent over MCP. It reaches only the sites its session may reach, so give `belljar mcp` an `--allow` list.
- **For more than that,** give the key from elsewhere with `BELLJAR_PROFILE_KEY` or a mounted `BELLJAR_PROFILE_KEY_FILE`. Then no key is written.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#threat-model-summary) for the data-lifetime table and the threat model.
