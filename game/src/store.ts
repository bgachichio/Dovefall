// Everything the game remembers about this device.
//
// Local-first, and that is not a slogan: the disk save is the source of truth
// and the network is a convenience. Every read below works with no connection,
// and every one of them has to survive `localStorage` throwing — which it does
// in a private window, in a WebView with site data blocked, and inside a
// thumbnail capture.

import type { RunSubmission } from './net/api.ts';

const KEY = 'dovefall.v1';

export interface Settings {
  // There is no music track, so there is no music setting. Saves written by an
  // older build still carry `music`; nothing reads it, and it costs one key.
  sfx: boolean;
  haptics: boolean;
  atmos: 0 | 1 | 2;
  flashing: boolean;
  lefthand: boolean;
  mode: 'kids' | 'easy' | 'normal' | 'hard' | 'pro';
  skin: string;
  lang: 'en' | 'sw';
  theme: 'auto' | 'light' | 'dark';
  fontScale: 0 | 1 | 2 | 3;
}

export interface Save {
  rev: number;
  installId: string;
  bests: Record<string, number>;
  /** What the leaderboard holds for this player. `bests` can be higher: it
   *  counts continued flights, which never rank. */
  ranked: Record<string, number>;
  /** Best unsent run per board, waiting for a connection. */
  pending: Record<string, { day: string; run: RunSubmission }>;
  /** The name was chosen here and the server has not heard it yet. */
  nameUnsent: boolean;
  feathers: number;
  owned: string[];
  tutorialDone: boolean;
  settings: Settings;
  /** Server identity, mirrored so the title screen can render offline. */
  name: string;
  tag: string;
  token: string;
  playStreak: number;
  dailyStreak: number;
  respawns: number;
}

const DEFAULTS: Save = {
  rev: 0,
  installId: '',
  bests: {},
  ranked: {},
  pending: {},
  nameUnsent: false,
  feathers: 0,
  owned: ['dove'],
  tutorialDone: false,
  settings: {
    sfx: true, haptics: true, atmos: 2, flashing: false,
    lefthand: false, mode: 'normal', skin: 'dove', lang: 'en',
    theme: 'auto', fontScale: 1,
  },
  name: '',
  tag: '',
  token: '',
  playStreak: 0,
  dailyStreak: 0,
  respawns: 0,
};

function newInstallId(): string {
  // OS.get_unique_id() is empty on the web, so the install id is ours to make.
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let cached: Save | null = null;
// Another tab wrote. Re-read before the next save, or this one's old copy wins.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => { if (e.key === KEY && !erased) cached = null; });
}

export function load(): Save {
  if (cached) return cached;
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY); } catch { /* private window */ }
  let s: Save = { ...DEFAULTS, settings: { ...DEFAULTS.settings } };
  if (raw) {
    try {
      const p = Object.fromEntries(
        Object.entries(JSON.parse(raw)).filter(([, v]) => v != null),
      ) as Partial<Save>;
      s = { ...s, ...p, settings: { ...s.settings, ...(p.settings ?? {}) } };
    } catch { /* corrupt: start clean rather than refuse to boot */ }
  }
  if (!s.installId) s.installId = newInstallId();
  cached = s;
  return s;
}

let erased = false;
/** True once the account is deleted. Nothing is written again until a reload. */
export const isErased = () => erased;

/** Forget the player. How this phone looks, sounds and reads is not about them. */
export function erase(): void {
  const { settings } = load();
  cached = { ...DEFAULTS, settings: { ...settings, skin: DEFAULTS.settings.skin }, installId: newInstallId() };
  erased = true;
  try {
    for (const k of ['dovefall.deadrun.v1', 'tally.vid', 'tally.at']) localStorage.removeItem(k);
    localStorage.setItem(KEY, JSON.stringify(cached));
  } catch { /* nothing was kept */ }
}

export function save(patch: Partial<Save>): Save {
  if (erased) return load(); // a reply still in the air must not bring them back
  const next = { ...load(), ...patch, rev: load().rev + 1 };
  cached = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* nothing to do */ }
  return next;
}

export function setSetting<K extends keyof Settings>(k: K, v: Settings[K]): Save {
  const s = load();
  return save({ settings: { ...s.settings, [k]: v } });
}

export function bestFor(mode: string): number {
  return load().bests[mode] ?? 0;
}

/** Returns true when this run set a personal best. Writes only on improvement. */
export function recordRun(mode: string, score: number, feathers: number): boolean {
  const s = load();
  const pb = score > (s.bests[mode] ?? 0);
  save({
    bests: pb ? { ...s.bests, [mode]: score } : s.bests,
    feathers: s.feathers + feathers,
  });
  return pb;
}
