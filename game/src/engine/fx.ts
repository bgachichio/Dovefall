// Feathers, sparks and one short shake. Pictures only: nothing here is read by
// the simulation or draws from its seeded stream, so it cannot change a course
// or a score.

import { GOLD, SKINS } from './constants.ts';
import { doveW, VW, type Sim } from './sim.ts';

interface Puff { x: number; y: number; vx: number; vy: number; age: number; life: number; size: number; colour: string }

const SHAKE_S = 0.22;
let puffs: Puff[] = [];
let shake = 0;

const spread = (n: number) => (Math.random() - 0.5) * 2 * n;

export function burst(s: Sim, kind: 'flap' | 'close' | 'death', skinId: string): void {
  const skin = SKINS.find((k) => k.id === skinId) ?? SKINS[0];
  const [n, speed, life] = kind === 'flap' ? [2, 90, 0.4] : kind === 'close' ? [9, 320, 0.45] : [16, 460, 0.8];
  for (let i = 0; i < n; i++) {
    puffs.push({
      x: VW * 0.26 - (kind === 'flap' ? doveW() * 0.25 : 0) + spread(30),
      y: s.y + spread(24),
      vx: spread(speed) - (kind === 'flap' ? 160 : 0),
      vy: spread(speed) + (kind === 'flap' ? 120 : 0),
      age: 0,
      life: life * (0.7 + Math.random() * 0.3),
      size: kind === 'death' ? 20 : 14,
      colour: kind === 'close' ? GOLD : i % 2 ? skin.G : skin.W,
    });
  }
  if (kind === 'death') shake = SHAKE_S;
}

/** How far to push the world this frame, in design units. */
export function shakeOffset(dt: number): [number, number] {
  if (shake <= 0) return [0, 0];
  shake = Math.max(0, shake - dt);
  const a = 18 * (shake / SHAKE_S);
  return [spread(a), spread(a)];
}

export function drawFx(g: CanvasRenderingContext2D, dt: number): void {
  if (!puffs.length) return;
  puffs = puffs.filter((p) => (p.age += dt) < p.life);
  for (const p of puffs) {
    p.vx *= 1 - 2.5 * dt;
    p.vy = p.vy * (1 - 2.5 * dt) + 260 * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    g.globalAlpha = 1 - p.age / p.life;
    g.fillStyle = p.colour;
    g.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size * 0.6);
  }
  g.globalAlpha = 1;
}
