import { describe, it, expect } from 'vitest';
import type { Translations } from '../../i18n/index';
import en from '../../i18n/locales/en';
import pl from '../../i18n/locales/pl';
import zhCN from '../../i18n/locales/zh-CN';
import ja from '../../i18n/locales/ja';
import de from '../../i18n/locales/de';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const locales: Record<string, Translations> = { en, pl, 'zh-CN': zhCN, ja, de };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

function getStringKeys(obj: Translations): string[] {
  return Object.keys(obj).filter(key => typeof (obj as AnyRecord)[key] === 'string');
}

function getFunctionKeys(obj: Translations): string[] {
  return Object.keys(obj).filter(key => typeof (obj as AnyRecord)[key] === 'function');
}

describe('i18n translations', () => {
  it('all locales should have the same string keys as English', () => {
    const enKeys = getStringKeys(en).sort();
    for (const [name, locale] of Object.entries(locales)) {
      if (name === 'en') continue;
      const keys = getStringKeys(locale).sort();
      expect(keys, `${name} is missing or has extra string keys vs en`).toEqual(enKeys);
    }
  });

  it('all locales should have the same function keys as English', () => {
    const enKeys = getFunctionKeys(en).sort();
    for (const [name, locale] of Object.entries(locales)) {
      if (name === 'en') continue;
      const keys = getFunctionKeys(locale).sort();
      expect(keys, `${name} is missing or has extra function keys vs en`).toEqual(enKeys);
    }
  });

  it('no string values should be empty', () => {
    for (const [name, locale] of Object.entries(locales)) {
      for (const key of getStringKeys(locale)) {
        const value = (locale as AnyRecord)[key] as string;
        expect(value.length, `${name}.${key} is empty`).toBeGreaterThan(0);
      }
    }
  });

  it('function translations should return strings', () => {
    for (const [name, locale] of Object.entries(locales)) {
      for (const key of getFunctionKeys(locale)) {
        const fn = (locale as AnyRecord)[key] as (...args: unknown[]) => string;
        const result = key === 'headingLevel' ? fn(1) : fn('test.md');
        expect(typeof result, `${name}.${key}() should return string`).toBe('string');
        expect(result.length, `${name}.${key}() returned empty string`).toBeGreaterThan(0);
      }
    }
  });

  it('zh-CN should have Chinese characters in most values', () => {
    const chineseRegex = /[\u4e00-\u9fff]/;
    const stringKeys = getStringKeys(zhCN);
    const skipKeys = new Set(['appName', 'bold', 'italic', 'strikethrough', 'inlineCode', 'mermaid', 'exportPdf', 'printScale', 'diffView', 'mergeView']);
    const keysToCheck = stringKeys.filter(k => !skipKeys.has(k));
    const chineseCount = keysToCheck.filter(key => chineseRegex.test((zhCN as AnyRecord)[key] as string)).length;
    const ratio = chineseCount / keysToCheck.length;
    expect(ratio, `Only ${(ratio * 100).toFixed(0)}% of zh-CN keys contain Chinese characters`).toBeGreaterThan(0.8);
  });

  it('ja should have Japanese characters in most values', () => {
    const japaneseRegex = /[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff]/;
    const stringKeys = getStringKeys(locales.ja);
    const skipKeys = new Set(['appName', 'bold', 'italic', 'strikethrough', 'inlineCode', 'mermaid', 'exportPdf', 'printScale', 'diffView', 'mergeView']);
    const keysToCheck = stringKeys.filter(k => !skipKeys.has(k));
    const japaneseCount = keysToCheck.filter(key => japaneseRegex.test((locales.ja as AnyRecord)[key] as string)).length;
    const ratio = japaneseCount / keysToCheck.length;
    expect(ratio, `Only ${(ratio * 100).toFixed(0)}% of ja keys contain Japanese characters`).toBeGreaterThan(0.8);
  });
});

describe('Git bar translations', () => {
  const rust = readFileSync(resolve(__dirname, '../../../src-tauri/src/git.rs'), 'utf8');
  const codes = [...rust.matchAll(/GitError::(?:new|with)\(\s*"([a-z_]+)"/g)].map((m) => m[1]);
  const outcomes = ['up_to_date', 'pulled', 'no_upstream', 'behind_dirty', 'behind_unsaved', 'pull_failed'];

  it('finds the error codes the Rust backend can return', () => {
    expect(new Set(codes).size).toBeGreaterThan(10);
  });

  for (const [name, tr] of Object.entries(locales)) {
    it(`${name}: every backend error code has its own message`, () => {
      const fallback = tr.gitErrorMessage('__unknown__');
      for (const code of new Set(codes)) {
        if (code === 'internal') continue;
        expect(tr.gitErrorMessage(code), code).not.toBe(fallback);
      }
    });

    it(`${name}: every sync outcome has its own message`, () => {
      const messages = outcomes.map((o) => tr.gitSyncMessage(o));
      expect(new Set(messages).size).toBe(outcomes.length);
    });

    it(`${name}: change kinds are described`, () => {
      for (const code of ['M', 'A', 'D', 'R', 'C', 'T', 'U', '?']) {
        expect(tr.gitChangeKind(code)).not.toBe(code);
      }
    });
  }
});
