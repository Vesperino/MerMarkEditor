import { mergeConfig } from 'vite';
import base from './vite.config';
import { appCspHeader } from './tests/e2e/helpers/csp-policy';

// Serves the built app on the e2e port with the policy from tauri.conf.json,
// the way the desktop app serves it. Used by playwright.csp.config.ts.
const csp = appCspHeader();

export default mergeConfig(base, {
  preview: {
    port: 1421,
    strictPort: true,
    headers: csp ? { 'Content-Security-Policy': csp } : {},
  },
});
