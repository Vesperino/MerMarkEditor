import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import mermaid from 'mermaid';
import {
  MERMAID_SECURE_KEYS,
  MERMAID_SECURITY_CONFIG,
  initializeDiagramEngine,
  recoverDiagramEngine,
} from '../../utils/mermaid-config';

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
    expect(source.match(/initializeDiagramEngine\(mermaid,/g)).toHaveLength(2);
    expect(source).not.toMatch(/mermaid\.initialize\(/);
    expect(source.match(/recoverDiagramEngine\(mermaid\)/g)).toHaveLength(2);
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

describe('diagram engine after a rejected init block', () => {
  const darkTheme = {
    startOnLoad: false,
    theme: 'base',
    ...MERMAID_SECURITY_CONFIG,
    themeVariables: { background: '#1a202c', primaryColor: '#2d3748', lineColor: '#a0aec0' },
  };
  const rejected = [
    '%%{init: {"theme":"base","themeVariables":{"primaryColor":"red;background:url(x)"}}}%%',
    'flowchart LR',
    '  A --> B',
  ].join('\n');
  const fine = ['flowchart LR', '  A --> B'].join('\n');

  beforeAll(() => {
    // jsdom has no layout; Mermaid measures text through these two calls.
    const proto = SVGElement.prototype as unknown as Record<string, unknown>;
    proto.getBBox = () => ({ x: 0, y: 0, width: 40, height: 16 });
    proto.getComputedTextLength = () => 40;
  });

  it('renders the next diagram instead of failing on every later call', async () => {
    initializeDiagramEngine(mermaid, darkTheme);
    await expect(mermaid.render('bad-one', rejected)).rejects.toBeTruthy();
    recoverDiagramEngine(mermaid);

    initializeDiagramEngine(mermaid, darkTheme);
    const { svg } = await mermaid.render('good-one', fine);
    expect(svg).toContain('<svg');
  });

  it('initializes again even when nobody recovered after the failure', async () => {
    initializeDiagramEngine(mermaid, darkTheme);
    await expect(mermaid.render('bad-two', rejected)).rejects.toBeTruthy();

    expect(() => initializeDiagramEngine(mermaid, darkTheme)).not.toThrow();
    const { svg } = await mermaid.render('good-two', fine);
    expect(svg).toContain('<svg');
  });

  it('still lets a diagram use its own valid colors', async () => {
    initializeDiagramEngine(mermaid, darkTheme);
    const { svg } = await mermaid.render('own-colors', [
      '%%{init: {"theme":"base","themeVariables":{"primaryColor":"#336699"}}}%%',
      fine,
    ].join('\n'));
    expect(svg).toContain('#336699');
  });
});
