// The client for the Dovefall API.
//
// Three rules, and they are the reason the game is playable on a Nairobi train:
//
//   1. Nothing here is ever awaited by the game loop.
//   2. Every call fails soft — a rejected promise means "no network", never
//      "the game is broken".
//   3. The local save is authoritative. The server is where scores go to be
//      compared, not where they are kept.

import { erase, load, save } from '../store.ts';
import { todayKey } from '../engine/rng.ts';

/**
 * Set at build time. Empty means the game runs entirely offline, which is a
 * valid state and the fastest rollback there is — no server, no bill, and the
 * game still plays.
 *
 * `?api=` overrides it, but ONLY on localhost. A session token is a bearer
 * credential, so a link that could repoint the live game at someone else's
 * server would be a token-exfiltration bug wearing a debugging hat. On a real
 * host the parameter is ignored.
 */
function resolveBase(): string {
  const built = (import.meta.env?.VITE_API_BASE ?? '').replace(/\/$/, '');
  if (typeof location === 'undefined') return built;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  if (!local) return built;
  const override = new URLSearchParams(location.search).get('api');
  return override ? override.replace(/\/$/, '') : built;
}

const API_BASE = resolveBase();
/**
 * The link a player sends to a friend.
 *
 * It defaults to the address this copy of the game is being served from, which
 * is the only value that cannot be wrong.
 *
 * VITE_SHARE_URL still wins, for the case where the canonical address and the
 * serving address are genuinely different.
 */
function shareUrl(): string {
  const built = import.meta.env?.VITE_SHARE_URL;
  if (built) return String(built).replace(/\/$/, '');
  if (typeof location === 'undefined') return '';
  return (location.origin + location.pathname).replace(/\/$/, '');
}

export const SHARE_URL = shareUrl();

export interface BoardEntry { rank: number; name: string; tag: string; score: number; at?: number; current?: number; }
export interface Streak {
  current: number;
  best: number;
  alive: boolean;
  /** 'advanced' | 'reset' | 'same_day' — null when nothing changed today. */
  outcome: string | null;
  milestone: string | null;
}
export interface Streaks { play: Streak; daily: Streak }
export interface Me { id: string; name: string; tag: string; respawns: number; streaks?: Streaks; }

/**
 * The Worker's wire shape, which is NOT this client's shape.
 *
 * Every endpoint that returns a player nests it under `player`, and three
 * fields are named differently on the wire than in the game: `suggestions`,
 * `balance` and `pay_link`. Reading the flat names off these responses yields
 * `undefined` — silently, because `undefined` is a valid thing to store.
 *
 * That single mismatch was six visible bugs: the chosen name never saved, the
 * name screen had nothing to suggest, the respawn counter read ♥0 forever, the
 * Paystack button opened about:blank, the leaderboard showed a duplicate "You"
 * row because it could not recognise its own name, and every boot wiped the
 * name again. So the translation happens HERE, once, at the boundary — and
 * `worker/test/contract.test.mjs` pins both halves so neither can drift.
 */
interface WirePlayer { id: string; name: string; tag: string; respawns?: number }

const asMe = (p: WirePlayer, streaks?: Streaks): Me => ({
  id: p.id, name: p.name, tag: p.tag, respawns: Number(p.respawns) || 0, streaks,
});

export const online = () => API_BASE !== '';

/** Routes that work with no session. Everything else signs in first. */
const PUBLIC = /^\/v1\/(auth|board|recovery\/claim)/;

let signingIn: Promise<unknown> | null = null;
/** One sign-in at a time: two at once would create two players for one phone. */
const ensureSession = () =>
  (signingIn ??= signInGuest().finally(() => { signingIn = null; }));

/** Set while an account is being deleted, and after: a call that signed in again
 *  now would make a new account out of the old one's ashes. */
let closing = false;

/**
 * One request, with a session behind it.
 *
 * Sessions end: after 90 days, or when another phone signs this one out. Signing
 * in again by device id returns the same player while this phone still belongs to
 * the account, and a fresh one when it does not. Either way the game goes on.
 */
async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!online() || closing) throw new Error('offline');
  if (PUBLIC.test(path)) return request<T>(path, init);
  if (!load().token) await ensureSession();
  try {
    return await request<T>(path, init);
  } catch (e) {
    if ((e as { status?: number }).status !== 401 || closing) throw e;
    await ensureSession();
    return request<T>(path, init);
  }
}

async function request<T>(path: string, init: RequestInit, timeoutMs = 6000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const token = load().token;
    const res = await fetch(API_BASE + path, {
      ...init,
      signal: ctl.signal,
      headers: {
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        // Which phone is asking. The server uses it to mark "this device" in
        // the device list and to know which one to KEEP when signing the
        // others out; it is the same id already sent when signing in, so it
        // discloses nothing new.
        'x-dovefall-device': load().installId,
        ...(init.headers ?? {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error((body as { message?: string }).message || res.statusText), { status: res.status, body });
    return body as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Keep who the server says we are, except a name it has not been told yet. */
function remember(m: Me, token = load().token): void {
  const s = load();
  save({
    token, tag: m.tag, respawns: m.respawns,
    ...(s.nameUnsent ? {} : { name: m.name }),
    ...(s.tag && s.tag !== m.tag ? { ranked: {} } : {}),
  });
}

/** A guest account: a chosen name, a derived tag, and a token held on this
 *  device. No email address is ever asked for. */
async function signInGuest(): Promise<Me & { token: string }> {
  const s = load();
  const r = await call<{ token: string; player: WirePlayer }>('/v1/auth/guest', {
    method: 'POST',
    body: JSON.stringify({ device_id: s.installId, name: s.name || undefined }),
  });
  const me = asMe(r.player);
  remember(me, r.token);
  return { ...me, token: r.token };
}

export async function me(): Promise<Me> {
  const r = await call<{ player: WirePlayer; streaks?: Streaks; bests?: { mode: string; score: number }[] }>('/v1/me');
  const m = asMe(r.player, r.streaks);
  remember(m);
  if (Array.isArray(r.bests)) {
    const ranked = Object.fromEntries(r.bests.map((b) => [b.mode, b.score]));
    const bests = { ...load().bests };
    for (const [mode, score] of Object.entries(ranked)) bests[mode] = Math.max(bests[mode] ?? 0, score);
    save({ ranked, bests });
  }
  if (load().nameUnsent) void setName(load().name).catch(() => { /* next time */ });
  return m;
}

export const suggestNames = () =>
  call<{ suggestions: string[] }>('/v1/names/suggest').then((r) => r.suggestions ?? []);

/** Saved here first, then sent; `me()` sends it again if this did not get through. */
export async function setName(name: string): Promise<Me> {
  const before = load().name;
  save({ name, nameUnsent: true });
  try {
    const m = asMe((await call<{ player: WirePlayer }>('/v1/me/name', { method: 'PUT', body: JSON.stringify({ name }) })).player);
    save({ nameUnsent: false });
    remember(m);
    return m;
  } catch (e) {
    if (refused(e)) save({ name: before, nameUnsent: false });
    throw e;
  }
}

export const board = (mode: string, limit = 25) =>
  call<{ entries: BoardEntry[] }>(`/v1/board/${mode}?limit=${limit}`).then((r) => r.entries);

export const dailyBoard = (limit = 25) =>
  call<{ day: string; seed: string; entries: BoardEntry[] }>(`/v1/board/daily?limit=${limit}`);

export const streakBoard = (limit = 25) =>
  call<{ entries: BoardEntry[] }>(`/v1/board/streaks?limit=${limit}`).then((r) => r.entries);

export interface RunResult {
  accepted: boolean;
  personal_best?: boolean;
  daily_best?: boolean;
  top_ten?: boolean;
  streaks?: Streaks;
  reason?: string;
  message?: string;
}

export interface RunSubmission {
  mode: string;
  score: number;
  duration_ms: number;
  seed: string;
  is_daily: boolean;
  flap_ticks: string;
  playfield_h: number;
  respawn_used: boolean;
  assist_active: boolean;
  build: string;
}

async function postRun(run: RunSubmission): Promise<RunResult> {
  const r = await call<RunResult>('/v1/runs', { method: 'POST', body: JSON.stringify(run) }).catch((e) => {
    // The day's course closed before this landed. The flight still counts.
    if (run.is_daily && e.body?.reason === 'wrong_daily_seed') return null;
    throw e;
  });
  if (!r) return postRun({ ...run, is_daily: false });
  if (r.personal_best) save({ ranked: { ...load().ranked, [run.mode]: run.score } });
  return r;
}

/** The server answered, and the answer was about the request rather than itself. */
export const refused = (e: unknown) => {
  const status = (e as { status?: number }).status ?? 0;
  return status >= 400 && status < 500 && status !== 401 && status !== 429;
};

/**
 * Fire and forget, but not forgotten: a run that meets a dead connection waits
 * on the phone and goes up with the next one that gets through.
 */
export async function submitRun(run: RunSubmission): Promise<RunResult> {
  try {
    const r = await postRun(run);
    void flushRuns();
    return r;
  } catch (e) {
    const { pending } = load();
    const slot = run.is_daily ? `daily:${todayKey()}` : run.mode;
    if (!refused(e) && !run.respawn_used && run.score > (pending[slot]?.run.score ?? 0)) {
      save({ pending: { ...pending, [slot]: { day: todayKey(), run } } });
    }
    throw e;
  }
}

export async function flushRuns(): Promise<void> {
  for (const [slot, { day, run }] of Object.entries(load().pending)) {
    try {
      // Yesterday's daily course is closed, but the flight still counts.
      await postRun({ ...run, is_daily: run.is_daily && day === todayKey() });
    } catch (e) {
      if (!refused(e)) return;
    }
    const { [slot]: sent, ...rest } = load().pending;
    // A better flight may have been queued here while this one was on its way.
    if (sent?.run.score === run.score && sent.run.seed === run.seed) save({ pending: rest });
  }
}

export interface RespawnInfo {
  respawns: number;
  payCode: string;
  /** null when no payment page is configured — the button must not be shown. */
  payUrl: string | null;
  perPayment: number;
  minKes: number;
}

export const respawns = (): Promise<RespawnInfo> =>
  call<{ balance: number; pay_code: string; pay_link: string | null; per_payment: number; min_kes: number }>(
    '/v1/respawns',
  ).then((r) => {
    save({ respawns: Number(r.balance) || 0 });
    return {
      respawns: Number(r.balance) || 0,
      payCode: r.pay_code,
      payUrl: r.pay_link || null,
      perPayment: Number(r.per_payment) || 3,
      minKes: Number(r.min_kes) || 50,
    };
  });

/** The heart leaves this phone first, so with no signal it still flies once, not
 *  forever. The server's count wins on the next visit; a charge is never queued,
 *  because one whose reply was lost would take a paid heart twice. */
export const spendRespawn = () => {
  save({ respawns: Math.max(0, load().respawns - 1) });
  return call<{ ok: boolean; balance: number }>('/v1/respawns/spend', { method: 'POST' })
    .then((r) => {
      const respawns = Number(r.balance) || 0;
      save({ respawns });
      return { respawns };
    });
};

export const issueRecovery = () => call<{ code: string }>('/v1/recovery/issue', { method: 'POST' });

/**
 * Move this phone onto the account a code belongs to. If an earlier try worked
 * and only its reply was lost, the code now reads as used, but this phone is
 * already in: signing in again finds that out.
 */
export async function claimRecovery(code: string): Promise<Me> {
  if (load().tag) await call('/v1/me'); // be sure which account this phone is on now
  const { tag } = load();
  try {
    const r = await call<{ token: string; player: WirePlayer }>('/v1/recovery/claim', {
      method: 'POST',
      body: JSON.stringify({ code, device_id: load().installId }),
    });
    save({ nameUnsent: false });
    remember(asMe(r.player), r.token);
  } catch (e) {
    if (!refused(e)) throw e;
    const { name, nameUnsent } = load();
    save({ nameUnsent: false });
    await ensureSession();
    if (!tag || load().tag === tag) { save({ name, nameUnsent }); throw e; }
  }
  return me();
}

/** The Worker signs out every device by bumping the account epoch, then hands
 *  back a token minted at the new one — so this phone stays in and the others
 *  do not. Without storing it, the caller signs ITSELF out. */
export const signOutOthers = () =>
  call<{ removed: boolean; count: number; token?: string }>('/v1/devices', { method: 'DELETE' })
    .then((r) => { if (r.token) save({ token: r.token }); return r; });

/** Delete the account, then everything about it on this phone. False means this
 *  phone had already been signed out of it, and nothing was deleted. */
export async function deleteAccount(): Promise<boolean> {
  const { token, tag } = load();
  const send = () => {
    closing = true;
    return request('/v1/me', { method: 'DELETE' }, 6000);
  };
  try {
    if (!token) await ensureSession();
    try {
      await send();
    } catch (e) {
      const { status, body } = e as { status?: number; body?: { error?: string } };
      // Already gone: an earlier try worked and only its reply was lost.
      if (body?.error !== 'unknown_player') {
        if (status !== 401) throw e;
        closing = false;
        await ensureSession();
        if (tag && load().tag !== tag) return false;
        await send();
      }
    }
    erase();
    return true;
  } catch (e) {
    closing = false;
    throw e;
  }
}
