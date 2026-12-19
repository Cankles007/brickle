import { initPWA } from '../pwa/index.js';
import { CHAIN } from './a.js';

const index = document.querySelector('meta[name="fixture-version"]').content;
window.__events = [];
window.__updateReady = 0;
window.__pwa = initPWA({
  onInstallable: (can, kind) => window.__events.push(['installable', can, kind ?? null]),
  onUpdateReady: () => {
    window.__updateReady += 1;
    window.__events.push(['updateReady']);
  },
});
window.__lazy = () => import('./lazy.js').then((m) => m.LAZY);
document.getElementById('v').textContent = `${index} ${CHAIN}`;
