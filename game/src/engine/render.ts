// Drawing. Everything here reads the sim and writes pixels; nothing here
// changes the sim, so a rendering bug can never change a score.
//
// The whole art set is text. A sprite is an array of strings, one character per
// pixel, and a palette maps characters to colours — which is why six dove skins
// cost nothing and the entire art budget is about 6 KB. Each sprite is rasterised
// once into an offscreen canvas per (sprite, palette, size) and cached.

import {
  CHAPTERS, SKINS, DOVE_FRAMES, GROUND_HZ, AIR_HZ, GATE_PATTERN, LANDMARKS,
  DOVE_W, DOVE_H, ATMOS_BACKDROP, ATMOS_OBSTACLE, FLASH_ALPHA_MAX,
  LIGHT_MIN, LIGHT_MAX, DUSK_WARM, DAY_LENGTH_PX, RIM, HORIZON, SHORE,
} from './constants.ts';
import { VW, VH, GROUND, curSpd, dsize, doveW, doveH, gateW, type Sim } from './sim.ts';
import { drawFx, shakeOffset } from './fx.ts';
import { reducedFlashing } from '../chrome.ts';

type Palette = Record<string, string>;
type Sprite = readonly string[];

const cache = new Map<string, HTMLCanvasElement>();

/** Rasterise a text sprite once. `px` is the size of one sprite pixel. With a
 *  `rim`, the shape is traced one sprite pixel wide, so it is that much bigger
 *  on every side. */
function raster(key: string, map: Sprite, pal: Palette, px: number, rim = 0): HTMLCanvasElement {
  const id = `${key}|${px}|${Object.values(pal).join('')}`;
  const hit = cache.get(id);
  if (hit) return hit;

  const w = Math.max(...map.map((r) => r.length));
  const c = document.createElement('canvas');
  c.width = Math.max(1, (w + rim * 2) * px);
  c.height = Math.max(1, (map.length + rim * 2) * px);
  const g = c.getContext('2d')!;
  g.imageSmoothingEnabled = false;
  const paint = (pass: string | null) => map.forEach((line, row) => {
    for (let col = 0; col < line.length; col++) {
      const colour = pal[line[col]];
      if (!colour) continue;
      g.fillStyle = pass ?? colour;
      if (pass) g.fillRect(col * px, row * px, px * 3, px * 3);
      else g.fillRect((col + rim) * px, (row + rim) * px, px, px);
    }
  });
  if (rim) paint(RIM);
  paint(null);
  // The cache is unbounded only in theory: sprites x skins x one pixel size.
  if (cache.size > 200) cache.clear();
  cache.set(id, c);
  return c;
}

// ------------------------------------------------------------------ colour
//
// Colours travel as numeric triples from the moment they leave the palette
// until the moment they reach the canvas. An earlier version cross-faded to an
// "rgb(...)" string and then fed it back into a "#rrggbb" parser, which
// produced NaN — and a NaN fill is not an error, it is a black screen.

type RGB = [number, number, number];

function hex(c: string): RGB {
  const p = parseInt(c.slice(1), 16);
  return [(p >> 16) & 255, (p >> 8) & 255, p & 255];
}

const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** Day/night, applied at full strength to the backdrop and half to obstacles. */
const light = (c: RGB, amount: number, warmth: number): RGB => [
  Math.min(255, c[0] * amount + 255 * warmth * 0.10),
  Math.min(255, c[1] * amount + 255 * warmth * 0.04),
  Math.min(255, c[2] * amount),
];

const css = (c: RGB): string =>
  `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;

export interface Look {
  sky: string; far: string; mid: string; gnd: string;
  ob: string; obd: string; obt: string; hzg: string; hza: string;
  kind: string;
}

/**
 * The palette in force right now: two chapters cross-faded, then the day curve.
 *
 * Both curves move in steps too small to see. Left continuous they nudged some
 * channel by one level about fifteen times a second, and every nudge is a new
 * key in the sprite cache: the art was being redrawn all flight, not once.
 */
const FADE_STEPS = 48;
const DAY_STEPS = 128;
let lookKey = '';
let lookNow: Look;

export function lookOf(s: Sim): Look {
  const fade = Math.round(s.palT * FADE_STEPS);
  const hour = Math.round(((s.dist % DAY_LENGTH_PX) / DAY_LENGTH_PX) * DAY_STEPS);
  const id = `${s.palFrom}|${s.palTo}|${fade}|${hour}`;
  if (id !== lookKey) {
    lookNow = mixLook(s.palFrom, s.palTo, fade / FADE_STEPS, hour / DAY_STEPS);
    lookKey = id;
  }
  return lookNow;
}

function mixLook(from: number, to: number, t: number, phase: number): Look {
  const a = CHAPTERS[from];
  const b = CHAPTERS[to];
  const daylight = LIGHT_MIN + (LIGHT_MAX - LIGHT_MIN) * (0.5 + 0.5 * Math.cos(phase * Math.PI * 2));
  const warm = DUSK_WARM * Math.max(0, Math.sin(phase * Math.PI * 2));

  const backdrop = 1 - (1 - daylight) * ATMOS_BACKDROP;
  const obstacle = 1 - (1 - daylight) * ATMOS_OBSTACLE;
  const key = (k: 'sky' | 'far' | 'mid' | 'gnd' | 'ob' | 'obd' | 'obt' | 'hzg' | 'hza') =>
    mix(hex(a[k]), hex(b[k]), t);

  return {
    sky: css(light(key('sky'), backdrop, warm)),
    far: css(light(key('far'), backdrop, warm)),
    mid: css(light(key('mid'), backdrop, warm)),
    gnd: css(light(key('gnd'), backdrop, warm)),
    ob: css(light(key('ob'), obstacle, warm)),
    obd: css(light(key('obd'), obstacle, warm)),
    obt: css(light(key('obt'), obstacle, warm)),
    hzg: css(light(key('hzg'), obstacle, warm)),
    hza: css(light(key('hza'), obstacle, warm)),
    kind: (t < 0.5 ? a.kind : b.kind) as string,
  };
}

// ------------------------------------------------------------------ draw
/**
 * `lead` is how far the wall clock is past the last physics tick. Drawing the
 * world where it is NOW, rather than where that tick left it, is what makes it
 * glide: a 90 Hz screen gets one tick on some frames and two on others, and
 * without this the gates visibly stutter between the two.
 *
 * `pad` is how much screen is left above and below the playfield. The world is
 * painted into it so the picture reaches the edges; nothing there can be hit.
 */
export function draw(g: CanvasRenderingContext2D, s: Sim, skinId: string, lead = 0, dt = 0, pad = 0): void {
  const L = lookOf(s);
  const px = dsize();
  const calm = reducedFlashing();
  const flying = s.phase === 'play' && s.countdown === 0;
  const shift = flying ? curSpd(s) * lead : 0;
  unit = 1 / (g.getTransform().a || 1);
  g.imageSmoothingEnabled = false;

  // sky and the three parallax bands
  g.fillStyle = L.sky;
  g.fillRect(0, -pad, VW + 2, VH + pad * 2 + 2);   // past the edge: a part-covered last row keeps old pixels

  const [sx, sy] = shakeOffset(dt);
  g.save();
  if (!calm) g.translate(sx, sy);

  drawLandmarks(g, s, L, px, shift);

  const floor = VH + pad + 40;
  g.fillStyle = L.far;
  // Wider than the view on every side, so a shake never shows the edge.
  g.fillRect(-40, VH * HORIZON, VW + 80, floor - VH * HORIZON);
  g.fillStyle = L.mid;
  g.fillRect(-40, VH * SHORE, VW + 80, floor - VH * SHORE);
  g.fillStyle = L.gnd;
  g.fillRect(-40, VH * GROUND, VW + 80, floor - VH * GROUND);

  drawParticles(g, s, L);
  drawGates(g, s, L, px, shift, pad);
  drawHazards(g, s, L, shift);
  drawDove(g, s, skinId, px, calm, s.phase === 'ready' || s.countdown > 0 ? 0 : s.vy * lead);
  drawFx(g, dt);
  g.restore();

  // Death flash, capped for photosensitivity — and skipped outright when the
  // player, or their phone, has asked for less flashing.
  if (s.flash > 0 && !calm) {
    g.fillStyle = `rgba(255,255,255,${(s.flash * FLASH_ALPHA_MAX).toFixed(3)})`;
    g.fillRect(0, -pad, VW, VH + pad * 2);
  }
}

/** One device pixel, in design units. Rounding to design units instead made
 *  everything land up to a pixel off its true path, unevenly. */
let unit = 1;
const snap = (v: number) => Math.round(v / unit) * unit;

function drawLandmarks(g: CanvasRenderingContext2D, s: Sim, L: Look, px: number, shift: number): void {
  for (const p of s.props) {
    const kind = CHAPTERS[p.ci].kind as keyof typeof LANDMARKS;
    const map = LANDMARKS[kind];
    if (!map) continue;
    const sprite = raster(`lm-${kind}`, map, { W: L.far }, px * 2);
    g.drawImage(sprite, snap(p.x - shift * 0.17), Math.round(VH * HORIZON - sprite.height));
  }
}

function drawGates(g: CanvasRenderingContext2D, s: Sim, L: Look, px: number, shift: number, pad: number): void {
  const w = gateW();
  const kind = L.kind as keyof typeof GATE_PATTERN;
  const pattern = GATE_PATTERN[kind];
  const tile = pattern
    ? raster(`gp-${kind}`, pattern, { K: L.obd, L: L.obt }, Math.max(1, Math.round(w / 8)))
    : null;

  for (const gate of s.gates) {
    const x = snap(gate.x - shift);
    if (x > VW || x + w < 0) continue;
    const top = snap(gate.top);
    const bottomY = snap(gate.top + gate.gap);

    for (const [y, h] of [[-pad, top + pad], [bottomY, VH + pad - bottomY]] as const) {
      if (h <= 0) continue;
      g.fillStyle = L.ob;
      g.fillRect(x, y, w, h);
      if (tile) {
        g.save();
        g.beginPath();
        g.rect(x, y, w, h);
        g.clip();
        for (let ty = y; ty < y + h; ty += tile.height) g.drawImage(tile, x, ty);
        g.restore();
      }
      // The dark edge sits inside the shape: the opening is exactly what it was.
      const edge = px / 2;
      g.fillStyle = L.obd;
      g.fillRect(x, y, edge, h);
      g.fillRect(x + w - edge, y, edge, h);
      // Lip: the eye reads the opening, so the opening gets the contrast.
      const lip = Math.max(6, px * 2);
      const ly = y < bottomY ? top - lip : bottomY;
      g.fillRect(x - px, ly, w + px * 2, lip);
      g.fillStyle = L.obt;
      g.fillRect(x - px + edge, ly + edge, w + px * 2 - edge * 2, lip - edge * 2);
    }
  }
}

// Each sprite is centred on its hitbox. They used to share a left edge, and the
// art is up to four times wider: the peak you saw was not the peak you hit.
function drawHazards(g: CanvasRenderingContext2D, s: Sim, L: Look, shift: number): void {
  const kind = L.kind as keyof typeof GROUND_HZ;
  for (const z of s.hz) {
    const mid = z.x - shift * (z.k === 'a' ? 1 + z.vx : 1) + z.w / 2;
    if (mid > VW * 1.25 || mid < -VW * 0.25) continue;
    if (z.k === 'g') {
      const map = GROUND_HZ[kind];
      if (!map) continue;
      const size = Math.max(1, Math.round(z.h / map.length));
      const sprite = raster(`gh-${kind}`, map, { W: L.hzg, K: L.obd, L: L.obt }, size, 1);
      g.drawImage(sprite, snap(mid - sprite.width / 2), Math.round(VH * GROUND - sprite.height + size));
    } else {
      const map = AIR_HZ[kind];
      if (!map) continue;
      const size = Math.max(1, Math.round(z.h / map.length));
      const sprite = raster(`ah-${kind}`, map, { W: L.hza, K: L.obd, O: L.obt }, size, 1);
      g.drawImage(sprite, snap(mid - sprite.width / 2), snap(z.y - sprite.height / 2));
    }
  }
}

function drawDove(g: CanvasRenderingContext2D, s: Sim, skinId: string, px: number, calm: boolean, drop: number): void {
  const skin = SKINS.find((k) => k.id === skinId) ?? SKINS[0];
  const pal: Palette = { W: skin.W, G: skin.G, D: skin.D, E: skin.E, O: skin.O };
  const frame = frameFor(s);
  const sprite = raster(`dove-${skinId}-${frame}`, DOVE_FRAMES[frame], pal, px);

  g.save();
  g.translate(VW * 0.26, s.y + drop);
  g.rotate(s.rot);
  // Invulnerability has to be legible without strobing at 3 Hz: when flashing
  // is reduced the dove goes steadily translucent instead of blinking.
  if (s.invuln > 0) {
    g.globalAlpha = calm ? 0.7 : 0.45 + 0.55 * Math.abs(Math.sin(s.t * 18));
  }
  g.drawImage(sprite, -doveW() / 2, -doveH() / 2, DOVE_W * px, DOVE_H * px);
  g.restore();
}

/** The wing leads the movement rather than following it — that is what makes a
 *  tap feel like it caused something. */
function frameFor(s: Sim): number {
  if (s.phase === 'dead') return 2;
  const FLAP_SEQUENCE = [0, 0, 3, 3, 1];
  const i = Math.floor(s.sinceFlap / 0.055);
  return FLAP_SEQUENCE[Math.min(i, FLAP_SEQUENCE.length - 1)];
}

function drawParticles(g: CanvasRenderingContext2D, s: Sim, L: Look): void {
  if (!s.parts.length) return;
  g.save();
  g.globalAlpha = 0.5;
  g.strokeStyle = L.hza;
  g.fillStyle = L.hza;
  for (const p of s.parts) {
    if (p.len > 0) {
      g.lineWidth = Math.max(1, p.z * 2);
      g.beginPath();
      g.moveTo(p.x, p.y);
      g.lineTo(p.x - p.len * 0.4, p.y + p.len);
      g.stroke();
    } else {
      g.beginPath();
      g.arc(p.x, p.y, p.r * p.z * 2, 0, Math.PI * 2);
      g.fill();
    }
  }
  g.restore();
}
