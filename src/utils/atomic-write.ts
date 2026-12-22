import { invoke } from '@tauri-apps/api/core';
import { readTextFile, writeTextFile, rename, remove, stat, exists } from '@tauri-apps/plugin-fs';
import { usesScopedSave } from './hidden-documents';

/** The longest file name (in UTF-8 bytes) that common file systems accept. */
const MAX_FILE_NAME_BYTES = 255;

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
function utf8Prefix(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += encoder.encode(char).length;
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * Unpredictable sibling name `<name>.<random>.<suffix>`: a temp file never
 * reuses a path that already exists. The name starts with the document's own
 * name (no extra leading dot), so it stays inside the same file-access scope
 * as the document itself. A name too long to take the added part within the
 * file name limit is cut (at a character boundary) before it.
 */
export function uniqueTempPath(filePath: string, suffix = 'tmp'): string {
  const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1;
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const tail = `.${random}.${suffix}`;
  const name = utf8Prefix(filePath.slice(cut), MAX_FILE_NAME_BYTES - new TextEncoder().encode(tail).length);
  return `${filePath.slice(0, cut)}${name}${tail}`;
}

/** Permission bits of the file being replaced, where the platform reports them. */
export async function readFileMode(filePath: string): Promise<number | undefined> {
  try {
    const info = await stat(filePath);
    return typeof info.mode === 'number' ? info.mode & 0o777 : undefined;
  } catch {
    // A new file has nothing to carry over. An existing file whose mode could
    // not be read is saved with default permissions; say so, but do not fail.
    try {
      if (await exists(filePath)) console.warn('Could not read the permissions of', filePath, '- saving with default permissions');
    } catch { /* existence unknown */ }
    return undefined;
  }
}

/**
 * Replaces `filePath` with `content`: the text goes to a new, exclusively
 * created temp file in the same folder (keeping the target's permission bits),
 * is read back and compared, then renamed over the target. The temp file is
 * removed when anything fails.
 */
export async function atomicWriteText(filePath: string, content: string): Promise<void> {
  const tmpPath = uniqueTempPath(filePath);
  try {
    const mode = await readFileMode(filePath);
    await writeTextFile(tmpPath, content, mode === undefined ? { createNew: true } : { createNew: true, mode });
    const written = await readTextFile(tmpPath);
    if (written !== content) {
      throw new Error('Atomic save verification failed: written content does not match');
    }
    await rename(tmpPath, filePath);
  } catch (error) {
    try { await remove(tmpPath); } catch { /* temp file may not exist */ }
    throw error;
  }
}

/** Like `atomicWriteText`, but lets the application's own save handle documents the plain file rule does not cover. */
export async function writeDocumentAtomically(filePath: string, content: string): Promise<void> {
  if (usesScopedSave(filePath) && await invoke<boolean>('save_scoped_document', { filePath, content })) return;
  await atomicWriteText(filePath, content);
}
