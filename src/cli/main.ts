// Entry point for the `safetycatch-photo` command (bundled to dist/cli/safetycatch-photo.js).

import { run } from './run.ts';

const code = await run(process.argv.slice(2), {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
});
process.exitCode = code;
