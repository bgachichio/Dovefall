// The failures a green suite was hiding. Each of these was reproduced against
// the shipped code before it was fixed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/index.js';
import { makeEnv, call } from './harness.mjs';
import { todayKey, dailySeed, seedCode } from '../src/rng.js';

const SECRET = 'sk_test_robustness';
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
  const left = env.DB._raw.prepare('SELECT respawns FROM players WHERE id = ?').get(other.id);
  assert.equal(left?.respawns, 3);
});

test('the daily board holds one difficulty, so everyone flew the same course', async () => {
  const env = makeEnv();
  const p = await guest(env, 1);
  const r = await submit(env, p.token, { mode: 'easy', is_daily: true, seed: seedCode(dailySeed(todayKey())) });
  assert.equal(r.json.accepted, true, 'still a perfectly good all-time run');
  assert.equal(r.json.daily_best, false);
  assert.equal((await call(worker, env, 'GET', '/v1/board/daily')).json.entries.length, 0);
});

test('a daily flight that crosses midnight UTC counts for the day it began', async () => {
  const env = makeEnv();
  const p = await guest(env, 1);
  const secondsToday = Math.floor(Date.now() / 1000) % 86400;
  const yesterday = dayKey(-1);
  const seed = seedCode(dailySeed(yesterday));

  // Long enough to have begun yesterday, whatever the clock says now.
  const spans = await submit(env, p.token, { is_daily: true, seed, duration_ms: (secondsToday + 60) * 1000 });
  assert.equal(spans.json.daily_best, true);
  const board = (await call(worker, env, 'GET', `/v1/board/daily?day=${yesterday}`)).json.entries;
  assert.equal(board.length, 1);

  // Anything older is a practice run on a course that has been studied.
  const old = await submit(env, p.token, {
    is_daily: true, seed: seedCode(dailySeed(dayKey(-3))), duration_ms: (secondsToday + 60) * 1000,
  });
  assert.equal(old.json.reason, 'wrong_daily_seed');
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
  await call(worker, env, 'DELETE', '/v1/me', { token: p.token });
  for (const t of ['bests', 'daily', 'saves', 'devices', 'rejects']) {
    assert.equal(env.DB._raw.prepare(`SELECT COUNT(*) n FROM ${t} WHERE player_id = ?`).get(p.id).n, 0, t);
  }
});
