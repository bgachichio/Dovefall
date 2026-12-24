import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Offline play and Add to Home Screen. Registered here rather than in the
// page, so it only ever reaches a device that can actually play.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => { /* not fatal */ });
  });
}

// A phone held sideways would squeeze the playfield to a strip and every control
// under the 44 px touch floor, so ask for it back. A short desktop window is not
// that case: it gets the game with bars either side.
const phone = matchMedia('(pointer: coarse) and (hover: none)').matches && navigator.maxTouchPoints > 0;
let settle = 0;
function checkRotation() {
  const cramped = phone && innerHeight < 480 && innerWidth > innerHeight;
  document.body.classList.toggle('cramped', cramped);
  if (cramped) dispatchEvent(new Event('blur')); // pauses the run
}
addEventListener('resize', () => { clearTimeout(settle); settle = window.setTimeout(checkRotation, 60); });
addEventListener('orientationchange', checkRotation);
checkRotation();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
