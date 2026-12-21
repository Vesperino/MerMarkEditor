import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type CspConfig = string | Record<string, string | string[]> | null | undefined;

/**
 * The Content-Security-Policy the desktop app ships with, as one header value.
 * Read from tauri.conf.json so tests are served under exactly that policy.
 */
export function appCspHeader(): string | null {
  const confPath = fileURLToPath(new URL('../../../src-tauri/tauri.conf.json', import.meta.url));
  const csp = (JSON.parse(readFileSync(confPath, 'utf8')) as { app: { security: { csp?: CspConfig } } }).app.security.csp;
  if (!csp) return null;
  if (typeof csp === 'string') return csp;
  return Object.entries(csp)
    .map(([directive, value]) => `${directive} ${Array.isArray(value) ? value.join(' ') : value}`)
    .join('; ');
}
