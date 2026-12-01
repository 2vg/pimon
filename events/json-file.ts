import { readJsonFile, writeAtomicJson } from "../shared/fs.ts";

export { readJsonFile };

/** Atomically writes pretty-printed JSON to a sibling temp file, fsyncing and renaming into place. */
export function writeJsonFile(file: string, value: unknown): void {
  writeAtomicJson(file, value, { pretty: true, fsync: true });
}
