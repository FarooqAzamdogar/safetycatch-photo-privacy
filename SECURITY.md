# Security policy

SafetyCatch Photo reads untrusted files (photos from anywhere) and promises
that photos never leave the device. We take both seriously.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through **GitHub private vulnerability reporting**: open the
repository's **Security** tab and choose **Report a vulnerability**. Include:

- what you found and its impact (for example: a crafted photo that crashes the
  parser, hangs it, makes `verify` pass while data remains, makes the app send
  a network request, or bypasses the Content Security Policy),
- steps or a small proof-of-concept file (synthetic files only, please: no
  real photos of people),
- the version (`safetycatch-photo --version` or the app footer) and your platform.

We aim to acknowledge reports within 7 days and to agree a disclosure date
with you, normally within 90 days. We will credit you in the CHANGELOG unless
you prefer otherwise.

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | Yes (current) |

Only the latest release receives fixes.

## Especially interesting

- Any input that makes `inspect`, `strip` or `verify` throw unexpectedly, hang,
  or use excessive memory.
- Any case where `strip` reports success but `verify` would pass a file that
  still contains identifying metadata (a "silent leak").
- Any network request made by the app or CLI (see "Network use" in the README).
- Redaction that can be reversed.
- Supply-chain concerns with the two runtime dependencies (MediaPipe Tasks
  Vision, c2pa-wasm) or the bundled model.

See [THREAT_MODEL.md](THREAT_MODEL.md) for what is in and out of scope.
