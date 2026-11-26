# Contributing to SafetyCatch Photo

Thank you for helping people share photos safely. Please read
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) first. Security issues go through
[SECURITY.md](SECURITY.md), not public issues.

## Set up

Requirements: Node.js 22.18+ (24 recommended) and npm. No native tools are
needed: everything is TypeScript, run directly by Node's type stripping, and
bundled with esbuild.

```sh
pnpm install --frozen-lockfile
pnpm run check      # typecheck + tests + build; must pass before you open a PR
```

| Script | What it does |
|---|---|
| `pnpm run typecheck` | `tsc --noEmit` for the app, CLI and library, plus the service worker config |
| `pnpm test` | `node --test "test/**/*.test.ts"` |
| `pnpm run build` | writes `dist/app` (PWA) and `dist/cli/safetycatch-photo.js` |
| `pnpm run serve` | serves `dist/app` on http://localhost:8080 |
| `pnpm run smoke` | end-to-end test of the built app in headless Chrome/Edge (optional; set `CHROME_PATH` if needed). It always closes the browser and deletes its temporary profile; never run two at once |
| `pnpm run knip` | finds unused files, exports and dependencies (Knip 6 via `pnpm dlx`; CI runs it on Linux) |
| `pnpm run safetycatch-photo -- <args>` | runs the built CLI |

## Layout

```
src/lib/      shared library (pure: no Node APIs; runs in browsers and Node)
src/cli/      safetycatch-photo command-line tool (Node)
src/app/      PWA (vanilla TypeScript + CSS), service worker, CSP
assets/models the bundled face model (with its checksum and license record)
scripts/      build, icon drawing, dev server, browser smoke test
test/         node:test suites; test/helpers/ generates every fixture
docs/         architecture and design notes
```

## Rules for changes

- **Every user-facing string goes in `src/lib/messages.ts`.** `index.html` is a
  template filled from that catalog at build time. Write at roughly a
  12-year-old's reading level: what happened, why it matters, what to do.
  Extra languages are welcome; mark them "machine translation, needs native
  review" until a native speaker has checked them.
- **Treat every byte as hostile.** Read through the helpers in `bytes.ts`,
  check every offset and length, cap counts and sizes, detect loops, and never
  let a parser throw anything but `ParseError` (inspection must never throw at
  all). Regular expressions must be linear (no nested unbounded quantifiers)
  and only run on capped input.
- **Fail safe.** If a file cannot be fully read, report "could not read the
  whole file", never "safe", and never write a half-cleaned file.
- **Allow-list, not block-list,** in `strip` and `verify`: keep only what is
  needed to display the picture.
- **No network.** No new runtime network access, CDNs, telemetry or remote
  code. The build fails if a forbidden host name appears in the app.
- **DOM safety:** build elements with `createElement`/`textContent` (see
  `src/app/dom.ts`). Never `innerHTML`, `eval`, `new Function` or
  `document.write` (a test enforces this).
- **Dependencies:** avoid new runtime dependencies. If one is truly needed it
  must be pure JS/WASM, permissively licensed (MIT, BSD, ISC, Apache-2.0,
  CC0), maintained, pinned with `npm install --save-exact`, justified in the
  README "Dependencies" table, recorded in NOTICE, and `pnpm audit --prod`
  must be clean. No non-commercial models or data.
- **Tests:** add tests with every change. Fixtures are generated in
  `test/helpers/` — no real photos, no real people, no copyrighted images,
  defanged domains only (`example.com`, `*.example`, `*.test`).

## How to add support for a new kind of hidden data

1. Teach the format module (`jpeg.ts`, `png.ts`, `webp.ts`, `heif.ts`) to
   recognize the segment/chunk/box and give it a `BlockKind`.
2. Decode what is needed to explain it (in `collect.ts` or a new parser).
3. Map it to a finding in `findings.ts` with a severity, and add the wording
   to `messages.ts`.
4. Make sure `strip` removes it (or keeps it only if needed to show the
   picture) and `verify` rejects it.
5. Add tests: parsing, the finding, stripping, verifying, and a truncated /
   corrupted variant in the robustness tests.

## How to add a language

Add a catalog next to `messages.ts` with the same keys, mark it as machine
translation if it is, and wire the selection into the app. Keep severity words
and placeholders (`{name}`) intact.

## Reviews

Pull requests need one maintainer review. Reviewers check: tests and
`pnpm run check` pass, hostile-input handling, no new network access, strings in
the catalog, accessibility (keyboard, focus, labels, contrast), and honest
wording (no promises we cannot keep).
