import { test as base, expect } from '@playwright/test';

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

export interface CspWatch {
  /** Everything the policy blocked so far (and clears the list). */
  take(): Promise<string[]>;
}

/**
 * Every test in this folder runs the production build under the app's policy
 * and fails if the page, an iframe or a worker reports a violation. A test that
 * provokes one on purpose reads it with `csp.take()` first.
 */
export const test = base.extend<{ csp: CspWatch }>({
  csp: [async ({ page }, use) => {
    const fromConsole: string[] = [];
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', event => {
        window.__cspViolations!.push(`${event.violatedDirective} ${event.blockedURI}`);
      }, true);
    });
    page.on('console', message => {
      if (/Content Security Policy|violates the following/i.test(message.text())) fromConsole.push(message.text().slice(0, 200));
    });
    const take = async () => {
      const found = fromConsole.splice(0);
      for (const frame of page.frames()) {
        try {
          found.push(...await frame.evaluate(() => window.__cspViolations?.splice(0) ?? []));
        } catch { /* frame navigated away or has no scripting */ }
      }
      return found;
    };
    await use({ take });
    expect(await take(), 'content security policy violations').toEqual([]);
  }, { auto: true }],
});

export { expect };
