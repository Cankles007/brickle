// PWA module: install prompt, offline service worker, update hand-off. Contract: docs/ARCHITECTURE.md.
export { initPWA } from './pwa.js';
export { isIOS, isIOSSafari, isStandalone, isInIframe, swSupport } from './detect.js';
