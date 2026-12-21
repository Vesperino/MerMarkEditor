import { invoke } from '@tauri-apps/api/core';
import { isLinuxPlatform, isMacPlatform } from './platform';

/** True when a path has a segment that starts with a dot (a hidden file or folder). */
export function hasHiddenSegment(path: string): boolean {
  return path.split(/[\\/]/).some(segment => segment.startsWith('.') && segment !== '.' && segment !== '..');
}

/**
 * Documents the generic file-access rule does not cover are saved by the
 * application itself: every document on macOS, hidden ones on Linux.
 * Other platforms keep the plain file-system path.
 */
export function usesScopedSave(path: string): boolean {
  return isMacPlatform() || (isLinuxPlatform() && hasHiddenSegment(path));
}

const remembered = new Set<string>();

/**
 * Asks the application to keep access to a hidden document the user already
 * opened or saved (and to its fixed staging copy). The application refuses
 * anything the file-access rule does not already allow.
 */
export async function rememberHiddenDocument(path: string): Promise<void> {
  if (!isLinuxPlatform() || !hasHiddenSegment(path) || remembered.has(path)) return;
  try {
    if (await invoke<boolean>('remember_hidden_document', { filePath: path })) remembered.add(path);
  } catch {
    // Access then lasts only for this session.
  }
}
