import { lstat, readTextFile, remove, writeTextFile } from '@tauri-apps/plugin-fs';

/** Name suffix of the copy that holds an AI change until it is accepted or discarded. */
export const AI_STAGING_SUFFIX = 'mermark-ai.tmp';

/** A staged copy is a Markdown document; anything larger is not read. */
export const MAX_AI_STAGING_BYTES = 20 * 1024 * 1024;

/** The one staging path of a document: `<doc>.mermark-ai.tmp` next to it (no added leading dot). */
export const aiStagingPath = (docPath: string): string => `${docPath}.${AI_STAGING_SUFFIX}`;

/**
 * Reads the staged copy left next to `docPath`, or returns null. Only a regular
 * file (a link is not followed) up to MAX_AI_STAGING_BYTES is read; anything
 * else is left alone.
 */
export async function readAiStagingCopy(docPath: string): Promise<{ path: string; content: string } | null> {
  const path = aiStagingPath(docPath);
  try {
    const info = await lstat(path);
    if (!info.isFile || info.isSymlink || info.isDirectory || info.size > MAX_AI_STAGING_BYTES) return null;
    return { path, content: await readTextFile(path) };
  } catch {
    return null; // absent or not accessible
  }
}

/**
 * Creates the staged copy: a new file, never written through an existing entry.
 * An entry already at the name (a leftover, or a link) is removed first (a link
 * is removed, not its target) and the file is then created exclusively; if the
 * name is taken again, or the entry can not be removed, this throws.
 */
export async function createAiStagingCopy(docPath: string, content: string): Promise<string> {
  const path = aiStagingPath(docPath);
  try {
    await writeTextFile(path, content, { createNew: true });
    return path;
  } catch (firstError) {
    let taken = false;
    try { await lstat(path); taken = true; } catch { /* nothing at the name */ }
    if (!taken) throw firstError;
  }
  await remove(path);
  await writeTextFile(path, content, { createNew: true });
  return path;
}
