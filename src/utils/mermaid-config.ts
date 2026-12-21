/**
 * Security settings shared by every `mermaid.initialize()` call.
 *
 * `strict` makes Mermaid sanitize labels and drop `javascript:` links and
 * click callbacks. The `secure` list names settings a diagram's own
 * `%%{init}%%` block or front matter may not change. Mermaid protects only a
 * few of them by default, so the ones that can pull in outside content
 * (`themeCSS`, the font families) and the sanitizer's options are added.
 */
export const MERMAID_SECURE_KEYS = [
  // Mermaid's own defaults
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'suppressErrorRendering',
  'maxEdges',
  // Could load outside content or loosen the sanitizer
  'themeCSS',
  'fontFamily',
  'altFontFamily',
  'dompurifyConfig',
];

export const MERMAID_SECURITY_CONFIG = {
  securityLevel: 'strict' as const,
  secure: MERMAID_SECURE_KEYS,
};

/** The part of the Mermaid object these helpers use. */
export interface DiagramEngine {
  initialize(config: Record<string, unknown>): void;
  mermaidAPI: { reset(): void };
}

/**
 * Drops the settings a diagram's own `%%{init}%%` block left behind.
 *
 * When such a block is rejected, Mermaid keeps it in its settings and applies
 * it again on the next `initialize()`, which then fails for every later
 * diagram until the page is reloaded.
 */
export function recoverDiagramEngine(engine: DiagramEngine): void {
  try {
    engine.mermaidAPI.reset();
  } catch {
    // Nothing more can be done here; the next render reports its own error.
  }
}

/** `initialize()` that recovers once from settings left by an earlier failed diagram. */
export function initializeDiagramEngine(engine: DiagramEngine, config: Record<string, unknown>): void {
  try {
    engine.initialize(config);
  } catch {
    recoverDiagramEngine(engine);
    engine.initialize(config);
  }
}
