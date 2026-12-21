import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const conf = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')) as {
  app: { windows: Array<{ create?: boolean }>; security: { csp: Record<string, string> | null; dangerousDisableAssetCspModification?: string[] } };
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

  it('lets the app build its first window itself, so it gets the navigation rules', () => {
    expect(conf.app.windows[0].create).toBe(false);
  });
});
