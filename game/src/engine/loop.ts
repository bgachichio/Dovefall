// The frame loop, the canvas sizing, and the input. Deliberately outside React:
// a 120 Hz accumulator must never wait on a render, and a tap must never wait
// on a state update.

import { draw, lookOf } from './render.ts';
import { FIXED, HORIZON, SHORE } from './constants.ts';
import { VW, VH, GROUND, step, queueFlap, type Sim } from './sim.ts';

/** Above 3x the extra pixels cost battery and buy nothing: the design canvas is
 *  1080 wide, and 3x on a 360 CSS px phone is already 1080. */
const DPR_CAP = 3;
/**
 * Spiral-of-death guard, matched to the Godot project's
 * `physics/common/max_physics_steps_per_frame = 12`. Returning from a locked
 * screen must not deliver a thousand physics steps at once, and it must not
 * deliver more than the Android build would have: twelve ticks is a tenth of a
 * second of world, and anything older than that is simply dropped.
 */
export const MAX_STEPS_PER_FRAME = 12;
const MAX_CATCHUP = MAX_STEPS_PER_FRAME * FIXED;

export interface LoopHandle {
  stop(): void;
  resize(): void;
}

export interface LoopOptions {
  canvas: HTMLCanvasElement;
  /** The box the playfield is fitted into — the whole visible area. */
  frame: HTMLElement;
  /** Sized by the loop to exactly the fitted playfield, and centred in the
   *  frame. The HUD lives inside it, so it lines up with the game on a wide
   *  screen instead of spreading to the window edges. */
  stage: HTMLElement;
  /** Called every frame with the live sim, for HUD state. */
  onFrame?: (s: Sim) => void;
  /** Called once per tick with the events the sim raised — sound, haptics. */
  onEvents?: (events: string[], s: Sim) => void;
  getSim: () => Sim | null;
  getSkin: () => string;
  paused: () => boolean;
}

export function startLoop(o: LoopOptions): LoopHandle {
  const { canvas } = o;
  const g = canvas.getContext('2d', { alpha: false })!;
  let raf = 0;
  let last = 0;
  let acc = 0;
  let cssW = 1;
  let cssH = 1;
  let scale = 1;
  let dpr = 1;
  /** Screen left over above and below the playfield, in CSS pixels. */
  let pad = 0;
  let painted = '';
  /** Sizing a canvas wipes it, so even a paused world is owed one more picture. */
  let blank = true;

  function resize(): void {
    const availW = o.frame.clientWidth;
    const availH = o.frame.clientHeight;
    if (availW < 1 || availH < 1) return;

    dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
    scale = Math.min(availW / VW, availH / VH);

    // The stage is exactly the fitted playfield, which keeps the HUD attached
    // to the game. The canvas is as wide, and runs on to the top and bottom of
    // the screen; on a laptop the frame paints the sides.
    cssW = Math.round(VW * scale);
    cssH = Math.round(VH * scale);
    o.stage.style.width = `${cssW}px`;
    o.stage.style.height = `${cssH}px`;
    pad = Math.max(0, Math.ceil((availH - cssH) / 2));
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH + pad * 2}px`;
    canvas.style.marginBlock = `${-pad}px`;
    painted = '';

    const bw = Math.max(1, Math.round(cssW * dpr));
    const bh = Math.max(1, Math.round((cssH + pad * 2) * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
      blank = true;
    }
  }

  function frame(now: number): void {
    raf = requestAnimationFrame(frame);
    const sim = o.getSim();
    if (!last) last = now;
    let dt = (now - last) / 1000;
    last = now;
    if (!sim) { acc = 0; return; }
    if (o.paused()) {
      acc = 0;
      if (!blank) return;
      dt = 0;
    }

    if (dt > MAX_CATCHUP) dt = MAX_CATCHUP;
    acc += dt;
    let steps = 0;
    while (acc >= FIXED && steps < MAX_STEPS_PER_FRAME) {
      step(sim, now);
      if (sim.events.length && o.onEvents) o.onEvents(sim.events.slice(), sim);
      acc -= FIXED;
      steps++;
    }

    // The sides carry the same sky and ground bands, at the same heights, and
    // follow the palette through the chapter cross-fades.
    const look = lookOf(sim);
    const id = `${look.sky}${look.far}${look.mid}${look.gnd}`;
    if (id !== painted) {
      painted = id;
      const top = (o.frame.clientHeight - cssH) / 2;
      const at = (f: number) => `${top + cssH * f}px`;
      const [a, b, c] = [at(HORIZON), at(SHORE), at(GROUND)];
      o.frame.style.background = `linear-gradient(${look.sky} ${a}, ${look.far} ${a} ${b}, ${look.mid} ${b} ${c}, ${look.gnd} ${c})`;
    }

    g.setTransform(dpr * scale, 0, 0, dpr * scale, 0, Math.round(pad * dpr));
    draw(g, sim, o.getSkin(), acc, dt, pad / scale);
    blank = false;

    o.onFrame?.(sim);
  }

  resize();
  raf = requestAnimationFrame(frame);

  return {
    stop() { cancelAnimationFrame(raf); },
    resize,
  };
}

/** Wire taps and the space bar to a flap. Pointer events, because they fire
 *  before the 300 ms click and cover mouse, pen and finger in one path. */
export function attachInput(
  el: HTMLElement,
  sim: () => Sim | null,
  onFlap?: () => void,
): () => void {
  const tap = (e: Event) => {
    // Pause and mute sit on the playfield and are not a flap.
    if (e.type === 'pointerdown' && (e.target as Element).closest('button')) return;
    const s = sim();
    if (!s) return;
    e.preventDefault();
    if (queueFlap(s)) onFlap?.();
  };
  const key = (e: KeyboardEvent) => {
    if (e.code !== 'Space' && e.code !== 'ArrowUp' && e.code !== 'Enter') return;
    if (e.repeat || (e.code === 'Enter' && document.activeElement instanceof HTMLButtonElement)) return;
    tap(e);
  };
  el.addEventListener('pointerdown', tap, { passive: false });
  window.addEventListener('keydown', key);
  return () => {
    el.removeEventListener('pointerdown', tap);
    window.removeEventListener('keydown', key);
  };
}
