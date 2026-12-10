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
- **Encrypted profiles**: bypassing the `EncryptedProfileStore` AES-256-GCM AAD binding (`principalId`, `profileId`, `version`, `allowedOrigins`), cross-tenant decryption, version-check bypass, or plaintext on disk.
- **Redaction**: auth headers, cookies, tokens, OAuth query parameters or URL fragments appearing unredacted in receipts, snapshots, signed receipts, or handoff pages.
- **Secret tripwire**: a registered secret, or its URL-encoded, double-URL-encoded, base64 or base64url form, reaching an origin it isn't scoped to without being blocked.

### Out of scope

- Secrets that leave in a form the tripwire doesn't claim to detect (encrypted, compressed, split across requests, or otherwise transformed by page script). The tripwire is defense in depth; the egress allow-list is the containment.
- Isolation between sessions on the local Chrome backend. Local sessions are separate processes on one host, not a multi-tenant boundary; use Firecracker for that.
- Google Chrome, V8 or Blink vulnerabilities (report them to the Chrome security team).
- Linux kernel, KVM or Firecracker VMM vulnerabilities (report them upstream).
- Sites blocking or challenging Belljar sessions (403/429, CAPTCHAs, bot checks). Belljar does not solve or bypass challenges.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#threat-model-summary) for the data-lifetime table and the threat model.
