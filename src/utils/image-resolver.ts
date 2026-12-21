import { blockWebImagesInMarkdown, isWebImageUrl } from './web-images';
import { readFile, stat } from '@tauri-apps/plugin-fs';
import { isImageFile } from './image-file-utils';
import type { TabImage } from '../composables/useTabs';

/**
 * True for an image path that names a location on another computer: it starts
 * with two path separators of either kind (after trimming). Such paths are never
 * read for a document's images. Relative paths are unaffected, including those of
 * a document that itself lives on a network share.
 */
export function isNetworkImagePath(src: string): boolean {
  return src.trim().replace(/\\/g, '/').startsWith('//');
}

/**
 * Resolves a relative image path to an absolute file path.
 */
function resolveToAbsolutePath(src: string, baseDir: string): string {
  const path = src.replace(/\\/g, '/');
  const absolutePath = /^(?:[a-z]:\/|\/)/i.test(path)
    ? path
    : `${baseDir.replace(/\\/g, '/').replace(/\/$/, '')}/${path}`;
  const root = absolutePath.match(/^(?:\/\/[^/]+\/[^/]+\/?|[a-z]:\/|\/)/i)?.[0] ?? '';
  const parts = absolutePath.slice(root.length).split('/');
  const normalized: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      normalized.pop();
    } else if (part !== '.' && part !== '') {
      normalized.push(part);
    }
  }
  return root + normalized.join('/');
}

export function resolveImageLink(href: string, documentPath?: string | null): TabImage | null {
  if (/^(?:https?:)?\/\//i.test(href)) {
    try {
      const url = new URL(href.startsWith('//') ? `https:${href}` : href);
      return isImageFile(url.pathname) ? { src: url.href, localFile: false } : null;
    } catch {
      return null;
    }
  }
  if (/^[a-z][\w+.-]*:/i.test(href) && !/^[a-z]:[/\\]/i.test(href)) return null;

  let path = href.split(/[?#]/, 1)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // A literal percent sign is valid in a filename.
  }
  if (!isImageFile(path)) return null;
  // Still an image link, but one that is never read: it opens as an unresolved image.
  if (isNetworkImagePath(href) || isNetworkImagePath(path)) return { src: '', localFile: true };
  const baseDir = documentPath ? getDirectoryFromFilePath(documentPath) : '';
  const absolute = /^(?:[a-z]:[/\\]|[/\\])/i.test(path);
  return { src: absolute || baseDir ? resolveToAbsolutePath(path, baseDir) : '', localFile: true };
}

function mimeForPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  const mimeMap: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    webp: 'image/webp',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
  };
  return mimeMap[ext] || 'image/png';
}

/** Largest local image file that is read into memory (50 MB). Larger files stay unresolved. */
export const MAX_LOCAL_IMAGE_BYTES = 50 * 1024 * 1024;

/**
 * Reads an image file only if it is a regular file (judged by what a link points
 * to) no larger than MAX_LOCAL_IMAGE_BYTES. Devices, pipes, directories and oversized
 * files are rejected before any read starts.
 */
async function readBoundedImageFile(absolutePath: string): Promise<Uint8Array> {
  const info = await stat(absolutePath);
  if (!info.isFile) throw new Error('Not a regular file');
  if (info.size > MAX_LOCAL_IMAGE_BYTES) {
    throw new Error(`Image is larger than ${MAX_LOCAL_IMAGE_BYTES} bytes`);
  }
  return readFile(absolutePath);
}

export async function fileToBlobUrl(absolutePath: string): Promise<string> {
  const bytes = await readBoundedImageFile(absolutePath);
  const blob = new Blob([bytes], { type: mimeForPath(absolutePath) });
  return URL.createObjectURL(blob);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const PRINT_INLINE_CONCURRENCY = 4;

/**
 * The separate print webview cannot load blob URLs owned by the editor.
 * Copy the displayed bytes into the print document without re-reading files.
 */
export async function inlineBlobImages(doc: Document): Promise<void> {
  const images = Array.from(doc.querySelectorAll<HTMLImageElement>('img[src^="blob:"]'));
  const uniqueUrls = [...new Set(images.map(img => img.src))];
  const dataUris = new Map<string, string>();
  let next = 0;

  const worker = async () => {
    while (next < uniqueUrls.length) {
      const src = uniqueUrls[next++];
      try {
        const response = await fetch(src);
        if (!response.ok) throw new Error(response.statusText);
        let blob = await response.blob();
        if (!blob.type) {
          const original = images.find(img => img.src === src)?.getAttribute('data-original-src');
          blob = new Blob([blob], { type: mimeForPath(original ?? '') });
        }
        dataUris.set(src, await blobToDataUri(blob));
      } catch (error) {
        // A revoked URL should not prevent the rest of the document from printing.
        console.warn('[ImageResolver] Failed to inline a print image', error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRINT_INLINE_CONCURRENCY, uniqueUrls.length) }, worker));

  for (const img of images) {
    const uri = dataUris.get(img.src);
    if (!uri) continue;
    img.src = uri;
    // Only needed for Markdown round-tripping; it would bloat the printed HTML.
    img.removeAttribute('data-original-src');
  }
}

const dataUriCache = new Map<string, string>();
const DATA_URI_CACHE_MAX = 40;

async function fileToDataUri(absolutePath: string): Promise<string> {
  if (dataUriCache.has(absolutePath)) return dataUriCache.get(absolutePath)!;
  const bytes = await readBoundedImageFile(absolutePath);
  const uri = `data:${mimeForPath(absolutePath)};base64,${bytesToBase64(bytes)}`;
  dataUriCache.set(absolutePath, uri);
  // Bound memory: base64 of large images is heavy; evict oldest beyond the cap.
  if (dataUriCache.size > DATA_URI_CACHE_MAX) {
    dataUriCache.delete(dataUriCache.keys().next().value as string);
  }
  return uri;
}

/**
 * Inlines local image references in a markdown string as base64 data URIs.
 * Used for Marp export/preview where the rendered HTML lives in a sandboxed
 * iframe (srcdoc) with no base URL, so relative/local paths can't be fetched.
 * Remote (http/https), data: and blob: sources are left untouched, except that
 * http/https images become a placeholder while web images are switched off,
 * unless `keepWebImages` is set (used for files the user exports).
 */
export async function inlineMarkdownImages(
  markdown: string,
  baseDir?: string,
  options: { keepWebImages?: boolean } = {},
): Promise<string> {
  const applyPolicy = options.keepWebImages ? (md: string) => md : blockWebImagesInMarkdown;
  const imageRe = /!\[([^\]]*)\]\(\s*([^)\s]+)((?:\s+"[^"]*")?)\s*\)/g;
  const matches = [...markdown.matchAll(imageRe)];
  const replacements = new Map<string, string>();

  await Promise.all(
    matches.map(async (m) => {
      const src = m[2];
      if (replacements.has(src)) return;
      if (/^(data:|blob:|https?:)/i.test(src) || isWebImageUrl(src)) return;
      if (isNetworkImagePath(src)) return;

      const isAbsolute = /^[a-zA-Z]:/.test(src) || src.startsWith('/');
      if (!isAbsolute && !baseDir) return;
      const absolutePath = isAbsolute ? src : resolveToAbsolutePath(src, baseDir!);

      try {
        replacements.set(src, await fileToDataUri(absolutePath));
      } catch (e) {
        console.warn(`[ImageResolver] Failed to inline image: ${absolutePath}`, e);
      }
    })
  );

  if (replacements.size === 0) return applyPolicy(markdown);
  return applyPolicy(
    markdown.replace(imageRe, (full, alt, src, title) => {
      const uri = replacements.get(src);
      return uri ? `![${alt}](${uri}${title})` : full;
    }),
  );
}

// Cache to avoid re-reading same files
const blobUrlCache = new Map<string, string>();

/**
 * Resolves local image paths in the editor DOM to displayable blob URLs.
 * Only modifies the DOM display — does NOT change Tiptap's internal model.
 *
 * @param container - The ProseMirror editor DOM element
 * @param baseDir - The directory of the currently opened file (optional for absolute paths)
 */
export async function resolveEditorImages(container: Element, baseDir?: string): Promise<void> {
  const images = container.querySelectorAll<HTMLImageElement>('img.editor-image');
  const promises = Array.from(images).map(async (img) => {
    const src = img.getAttribute('src') || '';

    // Skip images that are already resolved (blob/data/http URLs)
    if (/^(blob:|data:|https?:)/i.test(src)) return;
    // Skip empty src
    if (!src) return;
    // Never read a path on another computer; the image stays unresolved.
    if (isNetworkImagePath(src)) return;

    const isAbsolute = /^[a-zA-Z]:/.test(src) || src.startsWith('/');
    // Skip relative paths when we don't have a baseDir
    if (!isAbsolute && !baseDir) return;

    const absolutePath = isAbsolute ? src : resolveToAbsolutePath(src, baseDir!);

    // Preserve original path before replacing src with blob URL
    if (!img.getAttribute('data-original-src')) {
      img.setAttribute('data-original-src', src);
    }

    // Check cache
    if (blobUrlCache.has(absolutePath)) {
      img.src = blobUrlCache.get(absolutePath)!;
      return;
    }

    try {
      const blobUrl = await fileToBlobUrl(absolutePath);
      blobUrlCache.set(absolutePath, blobUrl);
      img.src = blobUrl;
    } catch (e) {
      console.warn(`[ImageResolver] Failed to load image: ${absolutePath}`, e);
    }
  });
  await Promise.all(promises);
}

/**
 * Extracts the directory from a file path.
 */
export function getDirectoryFromFilePath(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return lastSlash === 0 ? filePath[0] : filePath.substring(0, lastSlash);
}
