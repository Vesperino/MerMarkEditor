import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import mermaid from 'mermaid';
import { MERMAID_SECURE_KEYS, MERMAID_SECURITY_CONFIG } from '../../utils/mermaid-config';

describe('diagram security settings', () => {
  it('use the strict level and lock the settings that could load outside content', () => {
    expect(MERMAID_SECURITY_CONFIG.securityLevel).toBe('strict');
    for (const key of ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges']) {
      expect(MERMAID_SECURE_KEYS).toContain(key);
    }
    for (const key of ['themeCSS', 'fontFamily', 'altFontFamily', 'dompurifyConfig']) {
      expect(MERMAID_SECURE_KEYS).toContain(key);
    }
  });

  it('are applied by both initialize calls of the diagram view', () => {
    const source = readFileSync('src/components/MermaidNode.vue', 'utf8');
    expect(source.match(/mermaid\.initialize\(/g)).toHaveLength(2);
    expect(source.match(/\.\.\.MERMAID_SECURITY_CONFIG/g)).toHaveLength(2);
    expect(source).not.toMatch(/securityLevel\s*:\s*["']loose["']/);
  });

  it('keep a diagram\'s own init block from changing them', async () => {
    mermaid.initialize({ startOnLoad: false, ...MERMAID_SECURITY_CONFIG });
    await mermaid.parse([
      '%%{init: {"themeCSS": ".x{background:url(https://example.invalid/a.png)}", "fontFamily": "x;background:url(https://example.invalid/f.woff)", "securityLevel": "loose"}}%%',
      'flowchart LR',
      '  A --> B',
    ].join('\n'));
    const config = mermaid.mermaidAPI.getConfig();
    expect(config.securityLevel).toBe('strict');
    expect(config.themeCSS).toBeUndefined();
    expect(config.fontFamily).not.toContain('example.invalid');
  });
});
