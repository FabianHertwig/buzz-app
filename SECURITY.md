# Security Policy

## Reporting a Vulnerability

**Do not report security vulnerabilities through a public GitHub issue, pull
request, discussion, or other public channel.**

Use GitHub's private vulnerability reporting form instead:

**[Report a vulnerability privately](https://github.com/block/buzz-app/security/advisories/new)**

Submitting the form starts a private security advisory with the Buzz
maintainers. Use that advisory for vulnerability details, follow-up questions,
and coordinated remediation. Include as much detail as possible:

- A description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept (if available)
- The affected version(s) or commit range
- Any suggested mitigations you've identified

If GitHub's private reporting form is unavailable to you, email
**buzz@block.xyz** and do not include vulnerability details in a public issue.

You will receive an acknowledgment within **48 hours**. We aim to provide a
full response — including a timeline for a fix — within **7 days** of initial
contact. We'll keep you informed as we work toward a resolution.

We ask that you:

- Give us reasonable time to address the issue before any public disclosure
- Avoid accessing or modifying data that does not belong to you
- Not perform denial-of-service attacks or disrupt production systems

We will credit reporters in release notes unless you prefer to remain anonymous.

---

## Supported Versions

| Version | Supported |
|---------|-----------|
| `main` (latest) | ✅ Active |
| Previous releases | ⚠️ Best-effort; upgrade recommended |

Buzz is pre-1.0. We do not maintain long-term support branches at this stage.
All security fixes land on `main` first.

---

## Disclosure Policy

We follow [coordinated disclosure](https://en.wikipedia.org/wiki/Coordinated_vulnerability_disclosure).
We use the private advisory to coordinate validation, remediation, and
disclosure with the reporter. Reporters will be credited unless they request
anonymity.
