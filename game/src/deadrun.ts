// A run, carried across a page load.
//
// Two things reload the page under a player. "Pay with Paystack" leaves this tab
// and comes back as a fresh load, and a phone short of memory drops a tab that
// is in the background. The run itself lives in memory, so a copy is written
// whenever it pauses or goes to buy a heart, and the next boot takes it.

import { Rng } from './engine/rng.ts';
import { MODES, RESTART_MS } from './engine/constants.ts';
import { isErased } from './store.ts';
import type { Sim, Mode } from './engine/sim.ts';

const KEY = 'dovefall.deadrun.v1';
// Long enough to survive a slow checkout; short enough that a payment
// abandoned hours ago does not resurrect a run nobody is coming back to. Only a
// dead run expires: a paused one holds a score that is not banked yet.
const TTL_MS = 60 * 60_000;

// One run, one tab. A copy opened elsewhere takes the run over; otherwise every
// extra tab would be another try from the same score, or another heart spent.
const OWNER = Math.random().toString(36).slice(2);
let saved = false;

export function persistRun(s: Sim): void {
  if (s.phase === 'ready' || s.tutorial || isErased()) return;
  try {
    const { m: _m, rng, ...rest } = s;
    localStorage.setItem(KEY, JSON.stringify({
      at: Date.now(),
      owner: OWNER,
      sim: { ...rest, rng: { state: rng.state, currentSeed: rng.currentSeed } },
    }));
    saved = true;
  } catch { /* best effort — worst case the credit only updates the balance */ }
}

/**
 * The run is being resumed or abandoned: a later boot must not bring it back.
 * False means another tab has taken it, and it is no longer this one's to fly.
 */
export function claimRun(): boolean {
  if (!saved) return true;
  saved = false;
  try {
    if (JSON.parse(localStorage.getItem(KEY) ?? '{}').owner !== OWNER) return false;
    localStorage.removeItem(KEY);
  } catch { /* storage has gone, and no other tab can read it either */ }
  return true;
}

/** One-shot: removed whether or not it turns out to be usable. */
export function takeRun(): Sim | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
  } catch { return null; }
  if (!raw) return null;
  try {
    const { at, sim } = JSON.parse(raw);
    if (typeof at !== 'number' || (sim.phase === 'dead' && Date.now() - at > TTL_MS)) return null;
    const rng = Object.assign(new Rng(sim.seed), sim.rng);
    return {
      ...sim,
      m: MODES[sim.mode as keyof typeof MODES] as Mode,
      rng,
      // performance.now() resets to ~0 on this fresh page; the old value is
      // not merely stale, it is measuring a different clock. Back-date it
      // so the death is already past RESTART_MS on THIS page's clock,
      // rather than reporting a wait of tens of minutes.
      diedAt: performance.now() - RESTART_MS,
    };
  } catch {
    return null;
  }
}
