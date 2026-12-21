import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const conf = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')) as {
  app: { withGlobalTauri?: boolean; windows: Array<{ create?: boolean }>; security: { csp: Record<string, string> | null; dangerousDisableAssetCspModification?: string[] } };
};
const csp = conf.app.security.csp ?? {};

describe('content security policy of the app', () => {
  it('is defined and restricts scripts to the app\'s own files', () => {
    expect(conf.app.security.csp).toBeTruthy();
    expect(csp['default-src']).toBe("'self'");
    expect(csp['script-src']).toBe("'self'");
  });

  it('allows no code evaluation and no inline scripts anywhere', () => {
    for (const value of Object.values(csp)) {
      expect(value).not.toMatch(/unsafe-eval|unsafe-inline.*script|'unsafe-hashes'/);
    }
    expect(csp['script-src']).not.toMatch(/unsafe/);
  });

  it('blocks plugins, base address changes and form posts', () => {
    expect(csp['object-src']).toBe("'none'");
    expect(csp['base-uri']).toBe("'self'");
    expect(csp['form-action']).toBe("'none'");
  });

  it('keeps inline styles working by leaving style rules alone', () => {
    expect(csp['style-src']).toContain("'unsafe-inline'");
    expect(conf.app.security.dangerousDisableAssetCspModification).toContain('style-src');
  });

  it('allows one font host for the built-in slide theme and nothing else for styles or fonts', () => {
    expect(csp['style-src']).toBe("'self' 'unsafe-inline' https://fonts.bunny.net");
    expect(csp['font-src']).toBe("'self' data: https://fonts.bunny.net");
  });

  it('lets the page connect only to the app, its own blob pictures and the release API', () => {
    expect(csp['connect-src']).toBe("'self' ipc: http://ipc.localhost https://api.github.com blob:");
  });

  it('lets the app build its first window itself, so it gets the navigation rules', () => {
    expect(conf.app.windows[0].create).toBe(false);
  });
});

describe('Tauri API exposure', () => {
  it('is not global: page scripts have no window.__TAURI__', () => {
    expect(conf.app.withGlobalTauri).toBe(false);
  });

  it('is not relied on by the front end', () => {
    const files = execSync('git ls-files src index.html', { encoding: 'utf8' }).split(/\r?\n/).filter(f => /\.(ts|vue|html)$/.test(f) && !f.includes('__tests__'));
    const users = files.filter(f => /\b__TAURI__\b/.test(readFileSync(f, 'utf8')));
    expect(users).toEqual([]);
  });
});

describe('window permissions of the front end', () => {
  const caps = JSON.parse(readFileSync('src-tauri/capabilities/default.json', 'utf8')) as { permissions: Array<string | { identifier: string }> };
  const ids = caps.permissions.map(p => (typeof p === 'string' ? p : p.identifier));

  it('does not grant what the front end never calls', () => {
    for (const unused of ['deep-link:default', 'core:window:allow-set-focus', 'core:webview:allow-print', 'core:webview:allow-create-webview-window']) {
      expect(ids).not.toContain(unused);
    }
  });

  it('keeps what the front end does call', () => {
    for (const used of ['core:window:allow-set-title', 'core:window:allow-set-theme', 'core:window:allow-close', 'core:window:allow-destroy', 'shell:allow-open', 'updater:default', 'process:default']) {
      expect(ids).toContain(used);
    }
  });
});
