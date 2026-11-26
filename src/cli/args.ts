// Command-line argument parsing for safetycatch-photo (no dependencies).

import { CLI_NAME, cliText, fmt } from '../lib/messages.ts';

type Command = 'inspect' | 'strip' | 'verify' | 'help' | 'version';

export interface CliOptions {
  command: Command;
  paths: string[];
  json: boolean;
  recursive: boolean;
  outDir: string | null;
  keepIcc: boolean;
  keepOrientation: boolean;
  rename: boolean;
  force: boolean;
  allowIcc: boolean;
  c2paCheck: boolean;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const COMMANDS: readonly Command[] = ['inspect', 'strip', 'verify'];

export function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    command: 'help',
    paths: [],
    json: false,
    recursive: false,
    outDir: null,
    keepIcc: false,
    keepOrientation: true,
    rename: false,
    force: false,
    allowIcc: false,
    c2paCheck: true,
  };
  let commandSeen = false;
  let onlyPaths = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!onlyPaths && arg === '--') {
      onlyPaths = true;
      continue;
    }
    if (!onlyPaths && arg.startsWith('-') && arg !== '-') {
      const eq = arg.indexOf('=');
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const inlineValue = eq > 0 ? arg.slice(eq + 1) : undefined;
      switch (name) {
        case '-h':
        case '--help':
          return { ...opts, command: 'help' };
        case '-v':
        case '--version':
          return { ...opts, command: 'version' };
        case '--json':
          opts.json = true;
          break;
        case '-r':
        case '--recursive':
          opts.recursive = true;
          break;
        case '-o':
        case '--out': {
          const value = inlineValue ?? argv[++i];
          if (value === undefined || value.length === 0) throw new UsageError(fmt(cliText.missingValue, { option: name }));
          opts.outDir = value;
          break;
        }
        case '--keep-icc':
          opts.keepIcc = true;
          break;
        case '--keep-orientation':
          opts.keepOrientation = true;
          break;
        case '--drop-orientation':
        case '--no-keep-orientation':
          opts.keepOrientation = false;
          break;
        case '--rename':
          opts.rename = true;
          break;
        case '--force':
          opts.force = true;
          break;
        case '--allow-icc':
          opts.allowIcc = true;
          break;
        case '--no-c2pa-check':
          opts.c2paCheck = false;
          break;
        default:
          throw new UsageError(fmt(cliText.unknownOption, { option: name, cli: CLI_NAME }));
      }
      continue;
    }
    if (!commandSeen) {
      if (!COMMANDS.includes(arg as Command)) throw new UsageError(fmt(cliText.unknownCommand, { command: arg, cli: CLI_NAME }));
      opts.command = arg as Command;
      commandSeen = true;
      continue;
    }
    opts.paths.push(arg);
  }
  if (!commandSeen) return { ...opts, command: 'help' };
  if (opts.paths.length === 0) throw new UsageError(cliText.noFiles);
  return opts;
}
