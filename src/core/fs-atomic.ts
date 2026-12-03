import { readdirSync, unlinkSync } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface AtomicWriteItem {
  filePath: string;
  content: string;
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await Bun.write(tmpPath, content);
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Two-phase atomic batch write: stages every `.tmp` file on disk before
 * renaming any live target file, cleaning up all `.tmp` files on failure.
 */
export async function writeBatchAtomic(
  items: AtomicWriteItem[],
  onRenamed?: (index: number) => void,
): Promise<void> {
  if (items.length === 0) return;
  const staged = items.map((item) => ({
    ...item,
    tmpPath: `${item.filePath}.${crypto.randomUUID()}.tmp`,
  }));

  const written: string[] = [];
  try {
    for (const entry of staged) {
      await Bun.write(entry.tmpPath, entry.content);
      written.push(entry.tmpPath);
    }
  } catch (error) {
    await Promise.all(written.map((tmp) => unlink(tmp).catch(() => undefined)));
    throw error;
  }

  try {
    for (let i = 0; i < staged.length; i++) {
      const entry = staged[i]!;
      await rename(entry.tmpPath, entry.filePath);
      onRenamed?.(i);
    }
  } catch (error) {
    await Promise.all(staged.map((entry) => unlink(entry.tmpPath).catch(() => undefined)));
    throw error;
  }
}

/** Removes orphaned `.json.<uuid>.tmp` / `.jsonl.<uuid>.tmp` files left by crashes. */
export function sweepOrphanTmpFiles(dataDir: string): number {
  let removed = 0;
  try {
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name.endsWith(".tmp") &&
        (entry.name.includes(".json.") || entry.name.includes(".jsonl."))
      ) {
        try {
          unlinkSync(join(dataDir, entry.name));
          removed += 1;
        } catch {
          // Ignore races / ENOENT
        }
      }
    }
  } catch {
    // Ignore missing dataDir on startup
  }
  return removed;
}

/** Rejects existing mixed-case `.json` files in `dataDir` at boot to prevent case-insensitive FS aliasing. */
export function assertLowercaseJsonFiles(dataDir: string): void {
  let entries;
  try {
    entries = readdirSync(dataDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const stem = entry.name.slice(0, -5);
    if (stem !== stem.toLowerCase()) {
      throw new Error(
        `Mixed-case document file "${entry.name}" in "${dataDir}" is not allowed; rename it to lowercase "${entry.name.toLowerCase()}"`,
      );
    }
  }
}
