// Expands command-line paths (files and folders) into a list of image files.

import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp', '.heic', '.heif', '.avif']);

export interface InputFile {
  /** Path as found. */
  path: string;
  /** Path relative to the folder it was found in (just the name for files given directly). */
  relative: string;
}

export interface Expansion {
  files: InputFile[];
  missing: string[];
}

const MAX_FILES = 100_000;
const MAX_DEPTH = 32;

/**
 * Files named directly are always included (the format is detected from the
 * content). Inside folders, only files with image extensions are picked up.
 * Symbolic links inside folders are not followed.
 */
export async function expandPaths(paths: readonly string[], recursive: boolean): Promise<Expansion> {
  const files: InputFile[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const add = (p: string, relative: string): void => {
    const key = path.resolve(p);
    if (seen.has(key) || files.length >= MAX_FILES) return;
    seen.add(key);
    files.push({ path: p, relative });
  };
  const walk = async (dir: string, root: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return;
    let entries: string[];
    try {
      entries = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      let st;
      try {
        st = await lstat(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (recursive) await walk(full, root, depth + 1);
      } else if (st.isFile() && IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) {
        add(full, path.relative(root, full));
      }
    }
  };
  for (const p of paths) {
    let st;
    try {
      st = await lstat(p);
    } catch {
      missing.push(p);
      continue;
    }
    if (st.isDirectory()) await walk(p, p, 0);
    else if (st.isFile() || st.isSymbolicLink()) add(p, path.basename(p));
    else missing.push(p);
  }
  return { files, missing };
}
