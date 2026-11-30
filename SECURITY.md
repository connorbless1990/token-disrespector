# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through either channel:

1. **GitHub Security Advisories (preferred)** — go to the
   [Security tab](https://github.com/connorbless1990/token-disrespector/security)
   and choose "Report a vulnerability". This creates a private advisory and
   lets us coordinate a fix and a CVE if one is warranted.
2. **Email** — `security@<your-domain>` (replace before publishing).

Include: affected version or commit, reproduction steps, expected vs actual
behaviour, and your assessment of impact. A proof of concept is worth more than
a description.

## What is in scope

token-disrespector is a loopback proxy that sits between an AI coding agent and
a model server. The following are the interesting surfaces:

- **The proxy listener** (`127.0.0.1`, default port 8788) — the threat model
  assumes anything running on the same machine can reach it
- **The CCR store** (`~/.ctxroom`) — originals of every compressed block are
  written to disk. Anything that leaks or over-exposes that content matters
- **The `ctxroom_retrieve` MCP tool** — a model-controlled lookup by handle.
  Path traversal, handle forgery, or arbitrary file read here is critical
- **Marker injection** — content that manipulates the `[ctxroom: ...]` markers
- **Upstream forwarding** — header or credential handling on the way to the
  model server
- **TTL handling** — data that outlives its intended retention window

## Out of scope

- Anything requiring an attacker with local root already
- Findings that depend on modifying the source
- Reports generated purely by automated scanners with no demonstrated impact

## Our commitments

- Acknowledge your report within **3 business days**
- Keep you updated until the issue is resolved
- Credit you in the fix commit and advisory unless you ask us not to
- Never pursue legal action against researchers acting in good faith under
  this policy, provided you do not access or modify other people's data and
  give us reasonable time to fix the issue before public disclosure

## Supported versions

| Version | Supported |
|---|---|
| 1.x | Yes |
| < 1.0 | No |
