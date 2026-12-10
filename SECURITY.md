# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately rather than opening a public issue:

- Use **GitHub Security Advisories** ("Report a vulnerability" on the repository Security tab), or
- Email **security@peel.sh** with reproduction steps, affected component/commit SHA, and impact.

We aim to acknowledge reports within 48 hours and provide an initial triage and remediation timeline within 5 business days.

## Supported Versions

| Version          | Supported |
| ---------------- | --------- |
| `0.1.x` / `main` | Yes       |

## Scope

### In Scope

Security reports covering any of the following boundaries in Belljar are in scope:

- **Host egress custody & SSRF bypass**: reaching disallowed origins, private/loopback/link-local/cloud metadata (`169.254.169.254`) IPs, IPv4-mapped IPv6 bypasses, DNS rebinding, or off-site redirect custody escapes.
- **Token scoping & lifecycle fencing**: privilege escalation or cross-scope acceptance between `control`, `observer`, `live_view`, and `handoff` tokens; stale-generation reuse; post-revocation or post-expiry access; timing leaks in token comparison.
- **Cross-lease isolation & CDP bridge containment**: accessing targets/downloads/storage belonging to another lease, bypassing CDP method fencing, or leaking host-environment secrets into browser child processes or receipts.
- **Encrypted profile confidentiality & integrity**: bypassing `EncryptedProfileStore` AES-256-GCM AAD binding (`principalId`, `profileId`, `version`, `allowedOrigins`), cross-tenant decryption, CAS version bypass, or plaintext leakage on disk.
- **Credential & secret redaction**: unredacted auth headers, cookies, tokens, OAuth query params, or URL fragments leaking into network receipts, snapshots, signed receipts, or handoff HTML/JSON.

### Out of Scope

- Upstream Google Chrome / V8 / Blink zero-day vulnerabilities (report directly to Google Chrome Security).
- Host Linux kernel, KVM, or Firecracker VMM vulnerabilities (report to the respective upstream maintainers).
- Third-party website anti-bot policy changes, datacenter IP reputation blocks (403/429), or CAPTCHA/challenge gating (Belljar does not solve or bypass anti-bot challenges).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full data-custody table and threat model.
