// The failures a green suite was hiding. Each of these was reproduced against
// the shipped code before it was fixed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/index.js';
import { cleanName } from '../src/auth.js';
import { measure } from '../src/maintenance.js';
import * as store from '../src/store.js';
import { makeEnv, call } from './harness.mjs';
import { todayKey, dailySeed, seedCode } from '../src/rng.js';

const SECRET = 'not-a-real-key';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const dayKey = (offset) => todayKey(new Date(Date.now() + offset * 86400e3));

async function guest(env, n, name = `P${n}`) {
  const r = await call(worker, env, 'POST', '/v1/auth/guest', { body: { device_id: uuid(n), name } });
  return { token: r.json.token, id: r.json.player.id };
}

const run = (o = {}) => ({
  mode: 'normal', score: 10, duration_ms: 60000, seed: 'D0FE', is_daily: false,
  flap_ticks: 'AAEC', playfield_h: 1920, second_wind_used: false,
  assist_active: false, respawn_used: false, build: 'web', ...o,
});
const submit = (env, token, o) => call(worker, env, 'POST', '/v1/runs', { token, body: run(o) });

const pay = (env, code, reference) => {
  const raw = JSON.stringify({
    event: 'charge.success',
    data: {
      reference, amount: 5000, currency: 'KES',
      metadata: { custom_fields: [{ variable_name: 'player_code', value: code }] },
    },
  });
  return worker.fetch(new Request('https://api.test/v1/paystack/webhook', {
    method: 'POST',
    headers: { 'x-paystack-signature': createHmac('sha512', SECRET).update(raw).digest('hex') },
    body: raw,
  }), env, {});
};

test('a payment whose credit fails is not lost to the retry', async () => {
  const env = makeEnv({ PAYSTACK_SECRET_KEY: SECRET });
  const p = await guest(env, 1);
  const code = (await call(worker, env, 'GET', '/v1/respawns', { token: p.token })).json.pay_code;

  // D1 drops out exactly when the hearts are being added.
  const real = env.DB.prepare;
  env.DB.prepare = (sql) => {
    const st = real(sql);
    if (/respawns = respawns \+/.test(sql)) st.run = async () => { throw new Error('D1 unavailable'); };
    return st;
  };
  assert.equal((await pay(env, code, 'ref-1')).status, 500);

  env.DB.prepare = real;
  assert.equal((await pay(env, code, 'ref-1')).status, 200);
  await pay(env, code, 'ref-1');
  const { balance } = (await call(worker, env, 'GET', '/v1/respawns', { token: p.token })).json;
  assert.equal(balance, 3, 'paid once: three hearts, not none and not six');
});

test('recovering an account never deletes hearts someone paid for', async () => {
  const env = makeEnv({ PAYSTACK_SECRET_KEY: SECRET });
  const owner = await guest(env, 1);
  const { code } = (await call(worker, env, 'POST', '/v1/recovery/issue', { token: owner.token })).json;
  const other = await guest(env, 2);
  const payCode = (await call(worker, env, 'GET', '/v1/respawns', { token: other.token })).json.pay_code;
  await pay(env, payCode, 'ref-2');

  await call(worker, env, 'POST', '/v1/recovery/claim', { body: { code, device_id: uuid(2) } });
  const left = env.DB._raw.prepare('SELECT respawns FROM players WHERE id = ?').get(owner.id);
  assert.equal(left?.respawns, 3, 'they follow the player');
});

test('the daily board holds one difficulty, so everyone flew the same course', async () => {
  const env = makeEnv();
  const p = await guest(env, 1);
  const r = await submit(env, p.token, { mode: 'easy', is_daily: true, seed: seedCode(dailySeed(todayKey())) });
  assert.equal(r.json.accepted, true, 'still a perfectly good all-time run');
  assert.equal(r.json.daily_best, false);
  assert.equal((await call(worker, env, 'GET', '/v1/board/daily')).json.entries.length, 0);
});

test('a daily flight that crosses midnight UTC counts for the day it began', async (t) => {
  const at = (iso) => t.mock.timers.setTime(Date.parse(iso));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T00:05:00Z') });
  const env = makeEnv();
  const p = await guest(env, 1);
  const flown = (day, o) => submit(env, p.token, { is_daily: true, seed: seedCode(dailySeed(day)), ...o });

  assert.equal((await flown('2026-12-23')).json.daily_best, true);
  const board = (await call(worker, env, 'GET', '/v1/board/daily?day=2026-12-23')).json.entries;
  assert.equal(board.length, 1);

  // Anything older is a practice run on a course that has been studied.
  assert.equal((await flown('2026-12-21')).json.reason, 'wrong_daily_seed');

  // And claiming a flight of nine hours does not reopen a board that has closed.
  at('2026-12-24T08:30:00Z');
  for (const duration_ms of [9.4 * 3600e3, 9e15]) {
    assert.equal((await flown('2026-12-23', { score: 60, duration_ms })).json.reason, 'wrong_daily_seed');
  }
});

test('a lapsed streak is not shown as a live one', async () => {
  const env = makeEnv();
  const p = await guest(env, 1);
  env.DB._raw.prepare('UPDATE players SET daily_streak = 9, daily_best = 12, daily_last_day = ? WHERE id = ?')
    .run(dayKey(-40), p.id);
  const [row] = (await call(worker, env, 'GET', '/v1/board/streaks')).json.entries;
  assert.equal(row.score, 12, 'the record stands');
  assert.equal(row.current, 0, 'the streak does not');
});

test('top_ten is a fact about the board, not a synonym for personal best', async () => {
  const env = makeEnv();
  for (let i = 1; i <= 10; i++) {
    const p = await guest(env, i);
    assert.equal((await submit(env, p.token, { score: 20 + i, duration_ms: 90000 })).json.top_ten, true);
  }
  const low = await guest(env, 11);
  const r = await submit(env, low.token, { score: 5 });
  assert.equal(r.json.personal_best, true);
  assert.equal(r.json.top_ten, false);
});

test('coming back is noticed, even on a session that never signs in again', async () => {
  const env = makeEnv();
  const p = await guest(env, 1);
  env.DB._raw.prepare('UPDATE players SET last_seen_at = 1000 WHERE id = ?').run(p.id);
  await call(worker, env, 'GET', '/v1/me', { token: p.token });
  assert.ok(env.DB._raw.prepare('SELECT last_seen_at t FROM players WHERE id = ?').get(p.id).t > 1000);
});

test('erasure leaves nothing that names the player', async () => {
  const env = makeEnv();
  const p = await guest(env, 1);
  await submit(env, p.token, { score: 900, duration_ms: 1000 });   // logged as a reject
  await store.recordPayment(env.DB, {
    reference: 'ref_1', playerId: p.id, amount: 5000, currency: 'KES', status: 'credited', rawCode: 'K7M2QX9F', now: 1, hearts: 3,
  });
  await call(worker, env, 'DELETE', '/v1/me', { token: p.token });
  assert.deepEqual({ ...env.DB._raw.prepare('SELECT amount, player_id, raw_code FROM payments').get() },
    { amount: 5000, player_id: null, raw_code: null }, 'the money is still accounted for');
  for (const t of ['bests', 'daily', 'saves', 'devices', 'rejects', 'payments']) {
    assert.equal(env.DB._raw.prepare(`SELECT COUNT(*) n FROM ${t} WHERE player_id = ?`).get(p.id).n, 0, t);
  }
});

test('a payment code, once assigned, is never replaced', async () => {
  // Two first visits at once: both saw no code, and both now write one.
  const env = makeEnv();
  const { id } = await guest(env, 1);
  const first = await store.setPayCode(env.DB, id, 'AAAAAAAA');
  const second = await store.setPayCode(env.DB, id, 'BBBBBBBB');
  assert.deepEqual([first, second], ['AAAAAAAA', 'AAAAAAAA'], 'money sent with the first code would credit nobody');
});

test('one phone signing in twice at once is one player', async () => {
  const env = makeEnv();
  const device_id = uuid(1);
  const both = await Promise.all([1, 2].map(() => call(worker, env, 'POST', '/v1/auth/guest', { body: { device_id } })));
  assert.equal(both[0].json.player.id, both[1].json.player.id);
  assert.equal(env.DB._raw.prepare('SELECT COUNT(*) AS n FROM players').get().n, 1);
});

test('a flood of new accounts is refused, and pauses only new accounts', async () => {
  const used = {};
  const env = makeEnv({
    LIMITER: { limit: async ({ key, delta }) => { const n = used[key] ?? 0; if (n >= 30) return { success: false }; used[key] = n + delta; return { success: true }; } },
  });
  const p = await guest(env, 1);
  const flood = [];
  for (let i = 2; i < 40; i++) flood.push((await call(worker, env, 'POST', '/v1/auth/guest', { body: { device_id: uuid(i) } })).status);
  assert.equal(flood.filter((s) => s === 200).length, 9);
  assert.equal((await submit(env, p.token)).json.accepted, true);
  assert.equal((await call(worker, env, 'POST', '/v1/auth/guest', { body: { device_id: uuid(1) } })).status, 200, 'a known phone');
});

test('the budget guard sees a flood of accounts before the day is spent', async () => {
  const env = makeEnv();
  const now = Date.parse('2026-12-24T12:00:00Z') / 1000;
  const ins = env.DB._raw.prepare('INSERT INTO players (id, name, created_at, last_seen_at) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 5100; i++) ins.run(`p${i}`, 'x', now - 60, now);
  assert.equal((await measure(env.DB, now)).shed, 1, '5,100 accounts by noon is 81,600 writes by midnight');
  assert.equal((await call(worker, env, 'POST', '/v1/auth/guest', { body: { device_id: uuid(1) } })).status, 200, 'a forecast alone never turns a newcomer away');
  for (let i = 0; i < 5000; i++) ins.run(`q${i}`, 'x', now - 60, now);
  assert.equal((await measure(env.DB, now)).shed, 2);
});

test('no request a stranger can repeat reads the whole player table', () => {
  const { DB } = makeEnv();
  const plan = (sql) => DB._raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join('; ');
  assert.match(plan("SELECT 1 FROM players WHERE name = 'x' LIMIT 1"), /USING COVERING INDEX players_name/);
  const streaks = plan('SELECT name FROM players WHERE banned = 0 AND daily_best > 0 ORDER BY daily_best DESC, created_at ASC LIMIT 1');
  assert.match(streaks, /players_streak_board/);
  assert.doesNotMatch(streaks, /TEMP B-TREE/);
});

test('a name that draws nothing is not a name', () => {
  for (const blank of ['\u3164', '\u2800\u2800', '\u115F', ' \u200B ']) assert.equal(cleanName(blank, ''), '');
  assert.equal(cleanName('a'.repeat(23) + '\u{1F54A}\u{1F54A}'), 'a'.repeat(23) + '\u{1F54A}', 'an emoji is not cut in half');
});
