// The engine, at the level that matters: does it produce the same flight
// everywhere, and is the playfield the same size for everybody?
//
// Node 22 strips TypeScript types on import, so these run the real modules the
// browser runs — not a copy.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Rng, GODOT_CHECKSUM, dailySeed, seedCode } from '../src/engine/rng.ts';
import {
  createSim, step, queueFlap, spawn, replayBlob, continueRun, canRestart, 
  VW, VH, doveW, doveH, curGap, gateW, bandFor, rampFor, chapterIndex,
} from '../src/engine/sim.ts';
import { MAX_STEPS_PER_FRAME } from '../src/engine/loop.ts';
import { lookOf } from '../src/engine/render.ts';
import { gatePitch } from '../src/audio.ts';
import {
  FIXED, TERMINAL_MULT, MODES, CROSSFADE_S, RESTART_MS, SW_COUNTDOWN_S, CHAPTERS, RIM, DAY_LENGTH_PX,
} from '../src/engine/constants.ts';

// ------------------------------------------------------------------ the anchor
test('the RNG still reproduces the Godot checksum', () => {
  // Main.gd _determinism_check(), transcribed. If this moves, the web build and
  // the Android build are no longer the same game and the board is meaningless.
  const rng = new Rng(0xd0fe);
  const m = MODES.normal;
  let y = 0, v = 0, acc = 0;
  for (let i = 0; i < 600; i++) {
    if (i % 37 === 0) v = -m.flap;
    v = Math.min(v + m.grav * FIXED, m.grav * TERMINAL_MULT);
    y += v * FIXED;
    acc = (acc + rng.next()) % 4294967296;
  }
  assert.equal((Math.trunc(Math.abs(y) * 1000) ^ acc) >>> 0, GODOT_CHECKSUM);
});

test('a zero seed is coerced, exactly as in GDScript', () => {
  assert.equal(new Rng(0).currentSeed, 1);
  assert.equal(seedCode(0xd0fe), 'D0FE');
});

test('the daily seed is the same number for everyone on a given UTC day', () => {
  assert.equal(dailySeed('2026-09-03'), dailySeed('2026-09-03'));
  assert.notEqual(dailySeed('2026-09-03'), dailySeed('2026-09-04'));
});

// ------------------------------------------------------------------ fairness
test('the playfield is a constant — this is the whole leaderboard argument', () => {
  assert.equal(VW, 1080);
  assert.equal(VH, 1920);
  assert.equal(doveW(), 336);
  // 210 until the dove was redrawn shorter on 2026-09-09. What that change had
  // to preserve was the CLEARANCE — gap minus hitbox — and that is asserted
  // mode by mode, against the original tuning, in retune.test.mjs.
  assert.equal(doveH(), 168);
  assert.equal(gateW(), 135);

  // Band I opens wider on purpose — the first five gates are the tutorial the
  // game gives every player whether they asked for one or not.
  const s = createSim({ seed: 0xd0fe });
  assert.equal(s.score, 0);
  assert.equal(Math.round(curGap(s)), 936, 'normal, band I');

  s.score = 5;
  assert.equal(Math.round(curGap(s)), 802, 'normal, band II');
  const band = (VH * 0.74 - curGap(s)) - VH * 0.09;
  assert.equal(Math.round(band), 446, 'the placement band');

  s.score = 50;
  assert.ok(curGap(s) < 840, 'and it keeps tightening');
});

test('the same seed gives the same first three gates, every time', () => {
  const tops = () => createSim({ seed: 0xd0fe }).gates.map((g) => g.top);
  const a = tops();
  const b = tops();
  assert.deepEqual(a, b);
  assert.equal(a.length, 3);
  // And a different seed gives a different course, or the seed does nothing.
  assert.notDeepEqual(a, createSim({ seed: 0x1234 }).gates.map((g) => g.top));
});

test('every gate is placed inside the legal band', () => {
  for (const seed of [1, 0xd0fe, 0xffffffff, 12345]) {
    const s = createSim({ seed });
    for (let i = 0; i < 400; i++) spawn(s, 2000);
    for (const g of s.gates) {
      assert.ok(g.top >= VH * 0.09 - 1, `top ${g.top} above the ceiling`);
      assert.ok(g.top + g.gap <= VH * 0.74 + 1, `bottom ${g.top + g.gap} below the floor`);
    }
  }
});

// ------------------------------------------------------------------ tables
test('the difficulty tables step where they are supposed to', () => {
  assert.equal(bandFor(0).name, 'I');
  assert.equal(bandFor(5).name, 'II');
  assert.equal(bandFor(14).name, 'II');
  assert.equal(bandFor(15).name, 'III');
  assert.equal(bandFor(999).name, 'V');
  assert.equal(rampFor(0).dens, 0);
  assert.equal(rampFor(12).ground, true);
  assert.equal(rampFor(20).air, true);
  assert.equal(rampFor(35).drift, true);
  assert.equal(chapterIndex(0), 0);
  assert.equal(chapterIndex(5), 1);
  assert.equal(chapterIndex(15), 2);
  assert.equal(chapterIndex(30), 3);
});

test('the scenery never stops — it cycles the whole roster forever', () => {
  // Ten scenes now, the last starting at 145 (see CHAPTERS' own header for
  // why). Every threshold in between still resolves by the same linear scan
  // as the original four.
  assert.equal(chapterIndex(44), 3);   // still Nineveh, one point short
  assert.equal(chapterIndex(45), 4);
  assert.equal(chapterIndex(105), 7);
  assert.equal(chapterIndex(144), 8);
  assert.equal(chapterIndex(145), 9);  // the last defined scene

  // Past the last one, it advances every CHAPTER_CYCLE_STEP (20) points and
  // wraps — the seam has to be exact, or the sky jumps instead of fading.
  assert.equal(chapterIndex(164), 9, 'holds the last scene until the step is full');
  assert.equal(chapterIndex(165), 0, 'wraps to the first scene, not undefined');
  assert.equal(chapterIndex(184), 0);
  assert.equal(chapterIndex(185), 1);

  // A player who plays long enough sees the exact same scene again — that
  // is the promise, not a bug. One full lap of ten scenes at 20 points each
  // is 200 points after the wrap begins.
  assert.equal(chapterIndex(145), chapterIndex(145 + 200));
  assert.equal(chapterIndex(200), chapterIndex(200 + 200));

  // No score, however large, resolves to a scene that does not exist —
  // the one failure mode that would actually be visible as a broken sky.
  for (let score = 0; score <= 5000; score += 37) {
    const i = chapterIndex(score);
    assert.ok(i >= 0 && i < 10, `chapterIndex(${score}) = ${i}, out of range`);
  }
});

test('a harder mode is harder in every direction', () => {
  const easy = MODES.easy;
  const pro = MODES.pro;
  assert.ok(pro.gap < easy.gap, 'tighter gap');
  assert.ok(pro.spd > easy.spd, 'faster');
  assert.ok(pro.coy < easy.coy, 'less forgiveness');
  assert.ok(pro.hit >= easy.hit, 'a bigger hitbox');
});

// ------------------------------------------------------------------ the run
test('a dove left alone falls, hits the floor and dies', () => {
  const s = createSim({ seed: 0xd0fe });
  queueFlap(s);
  assert.equal(s.phase, 'play');
  for (let i = 0; i < 2000 && s.phase === 'play'; i++) step(s, i * 8);
  assert.equal(s.phase, 'dead');
  assert.equal(s.deathCause, 'floor');
  assert.equal(s.score, 0);
});

test('a flap arrests the fall on the very next tick', () => {
  const s = createSim({ seed: 0xd0fe });
  queueFlap(s);
  for (let i = 0; i < 40; i++) step(s, i);
  const falling = s.vy;
  assert.ok(falling > 0, 'gravity is working');
  queueFlap(s);
  step(s, 0);
  assert.ok(s.vy < 0, 'and the tap reverses it immediately');
  assert.equal(s.vy, -MODES.normal.flap + MODES.normal.grav * FIXED);
});

test('an autopilot can score, and the same seed scores the same', () => {
  // Fly to the middle of the next gap. Not clever, just deterministic.
  function play(seed) {
    const s = createSim({ seed });
    queueFlap(s);
    for (let i = 0; i < 40_000 && s.phase === 'play'; i++) {
      const next = s.gates.find((g) => !g.passed);
      if (next) {
        const target = next.top + next.gap * 0.5;
        if (s.y > target && s.vy > -80) queueFlap(s);
      }
      step(s, i * 8);
    }
    return { score: s.score, ticks: s.tick, blob: replayBlob(s) };
  }
  const a = play(0xd0fe);
  assert.ok(a.score > 5, `autopilot scored ${a.score}`);
  assert.deepEqual(play(0xd0fe), a, 'identical replay from an identical seed');
});

test('the replay blob is the flap ticks, and it is small', () => {
  const s = createSim({ seed: 0xd0fe });
  queueFlap(s);
  for (let i = 0; i < 1200 && s.phase === 'play'; i++) {
    if (i % 24 === 0) queueFlap(s);
    step(s, i * 8);
  }
  const blob = replayBlob(s);
  assert.ok(blob.length > 0);
  assert.ok(blob.length < s.flapTicks.length * 3, 'delta-encoded, not one byte per tick');
  assert.match(blob, /^[A-Za-z0-9+/]+={0,2}$/);
});

test('continuing clears the sky ahead, or the player pays and dies to the same gate', () => {
  const s = createSim({ seed: 0xd0fe });
  queueFlap(s);
  for (let i = 0; i < 3000 && s.phase === 'play'; i++) step(s, i * 8);
  assert.equal(s.phase, 'dead');

  continueRun(s);
  assert.equal(s.phase, 'play');
  assert.ok(s.invuln > 0, 'and a moment of invulnerability');
  assert.ok(s.countdown > 0, 'and a countdown before the world moves');
  const clearTo = VW * 0.26 + doveW() * 2.6;
  for (const g of s.gates) {
    assert.ok(g.x >= clearTo || g.passed, 'nothing unpassed is still in the way');
  }
});

test('a run that is continued is marked, so it can never be ranked', () => {
  const s = createSim({ seed: 1 });
  assert.equal(s.respawnUsed, false);
  continueRun(s);
  assert.equal(s.respawnUsed, true);
});

test('atmosphere never touches the seeded stream', () => {
  // Turning particles down for battery must not change the course.
  const full = createSim({ seed: 0xd0fe, atmos: 2 }).gates.map((g) => g.top);
  const none = createSim({ seed: 0xd0fe, atmos: 0 }).gates.map((g) => g.top);
  assert.deepEqual(none, full);
});

// ------------------------------------------------- parity with the Godot build
//
// These exist because the port lost each of them once. Every case below is a
// line of scripts/Game.gd or project.godot that the web build has to honour or
// the game stops feeling like the game.

test('a flap reports itself, so feedback can fire on the input event', () => {
  // Game.gd fired the sound and the buzz in _queue_flap(), not on the tick,
  // with a comment about the 8 ms it saves. The port routed it through the
  // per-tick event list, which step() clears before anyone reads it — so the
  // flap was silent. queueFlap now returns whether it took one.
  const s = createSim({ seed: 0xd0fe });
  assert.equal(queueFlap(s), true, 'the first tap starts the run and flaps');
  assert.equal(s.phase, 'play');
  assert.equal(queueFlap(s), true, 'and so does the next');

  s.phase = 'dead';
  assert.equal(queueFlap(s), false, 'a dead dove does not flap');

  s.phase = 'play';
  s.countdown = 2;
  assert.equal(queueFlap(s), false, 'nor does one waiting on a countdown');
});

test('the respawn countdown freezes the world, t included', () => {
  // Godot paused the whole tree during the countdown. `t` drives gate drift,
  // so letting it advance would move the gates while the player watches a
  // number count down — the one moment they are promised nothing changes.
  const s = createSim({ seed: 0xd0fe });
  queueFlap(s);
  for (let i = 0; i < 400; i++) step(s, i * 8);
  continueRun(s);

  const before = { t: s.t, x: s.gates.map((g) => g.x), y: s.y };
  for (let i = 0; i < 60; i++) step(s, i);
  assert.equal(s.t, before.t, 't does not advance');
  assert.deepEqual(s.gates.map((g) => g.x), before.x, 'nothing moves');
  assert.equal(s.y, before.y, 'and the dove holds');
  assert.ok(s.countdown < SW_COUNTDOWN_S, 'but the countdown is running');
});

test('the countdown lands on exactly zero, not a float short of it', () => {
  // SW_COUNTDOWN_S / FIXED is an exact integer of ticks (252), but neither
  // number is exact in binary floating point: ticking down by FIXED that
  // many times lands on 5.49e-15, not 0 — confirmed directly, outside this
  // engine, before writing the fix. `countdown > 0` gates the overlay in the
  // UI, so that residue meant the "1" never went away until the next
  // respawn. This checks the EXACT tick the countdown is due to end on, not
  // some tick after it — a few extra ticks would let Math.max's own clamp
  // paper over the bug once the residue goes negative, and prove nothing.
  const s = createSim({ seed: 0xd0fe });
  queueFlap(s);
  for (let i = 0; i < 400; i++) step(s, i * 8);
  continueRun(s);

  const ticks = Math.round(SW_COUNTDOWN_S / FIXED);
  for (let i = 0; i < ticks; i++) step(s, i);
  assert.equal(s.countdown, 0, 'countdown did not land on exactly zero on schedule');
});

test('input is ignored for RESTART_MS after a death', () => {
  const s = createSim({ seed: 0xd0fe });
  s.diedAt = 1000;
  assert.equal(canRestart(s, 1000), false, 'the tap that killed you does not restart');
  assert.equal(canRestart(s, 1000 + RESTART_MS - 1), false);
  assert.equal(canRestart(s, 1000 + RESTART_MS), true);
});

test('the chapter cross-fade takes CROSSFADE_S, not a hard-coded number', () => {
  const s = createSim({ seed: 0xd0fe });
  s.palT = 0;
  queueFlap(s);
  const ticks = Math.round(CROSSFADE_S / FIXED);
  for (let i = 0; i < ticks - 2; i++) step(s, i * 8);
  assert.ok(s.palT < 1, `still fading after ${ticks - 2} ticks`);
  step(s, 0);
  step(s, 0);
  step(s, 0);
  assert.equal(s.palT, 1, 'and complete at CROSSFADE_S');
});

test('catch-up is capped at the Godot project\'s twelve steps per frame', () => {
  // project.godot: physics/common/max_physics_steps_per_frame = 12. Returning
  // from a locked screen must not deliver a thousand ticks of world at once,
  // and must not deliver more than the Android build would have.
  assert.equal(MAX_STEPS_PER_FRAME, 12);
});

test('the gate tone climbs a semitone every five points', () => {
  // Game.gd: Sfx.play("gate", pow(1.0595, floori(score / 5))). Most of why a
  // long run feels like it is going somewhere.
  assert.equal(gatePitch(0), 1);
  assert.equal(gatePitch(4), 1);
  assert.ok(Math.abs(gatePitch(5) - 1.0595) < 1e-9);
  assert.ok(gatePitch(50) > gatePitch(25));
});

test('every opening overlaps the last by more than a dove', () => {
  // The dove is wider than the space between gates, so it is inside one opening
  // before it has left the previous. Before spawn() enforced this, 28% of late
  // gates on pro and 14% on hard had no line through them at any skill.
  for (const mode of ['easy', 'normal', 'hard', 'pro']) {
    for (const score of [25, 30, 50]) {
      for (let seed = 1; seed <= 60; seed++) {
        const s = createSim({ mode, seed, atmos: 0 });
        s.score = score;
        spawn(s, 0);
        for (let i = 0; i < 40; i++) {
          const a = s.gates.at(-1);
          spawn(s, 0);
          const b = s.gates.at(-1);
          const open = Math.min(a.base + a.gap, b.base + b.gap) - Math.max(a.base, b.base);
          assert.ok(open > doveH() * s.m.hit + 60, `${mode} seed ${seed} score ${score}: ${open.toFixed(0)}px`);
        }
      }
    }
  }
});

test('threading a gate closely pays a second feather, and never a point', () => {
  const pass = (clearance) => {
    const s = createSim({ seed: 1, atmos: 0 });
    queueFlap(s);
    step(s, 0);
    s.hz = [];
    s.vy = 0;
    s.y = 900;
    s.gates = [{ x: VW * 0.26 - (doveW() * s.m.hit) / 2 - gateW() + 1, gap: 800, passed: false, drift: 0, ph: 0,
      top: 900 - (doveH() * s.m.hit) / 2 - clearance, base: 0 }];
    step(s, 0);
    return { score: s.score, feathers: s.feathers, close: s.events.includes('close') };
  };
  assert.deepEqual(pass(20), { score: 1, feathers: 2, close: true });
  assert.deepEqual(pass(200), { score: 1, feathers: 1, close: false });
});

test('what can kill you stands out in every scene, at every hour', () => {
  const lum = (c) => {
    const rgb = c[0] === '#' ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : c.match(/\d+/g).map(Number);
    const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const faint = [];
  for (let i = 0; i < CHAPTERS.length; i++) {
    for (let hour = 0; hour < 16; hour++) {
      const L = lookOf({ palFrom: i, palTo: i, palT: 1, dist: (hour / 16) * DAY_LENGTH_PX });
      for (const [what, inks, grounds] of [
        ['air hazard', [L.hza, RIM], [L.sky, L.far]],
        ['ground hazard', [L.hzg, RIM], [L.far, L.mid]],
        ['gate', [L.ob, L.obd, L.obt], [L.sky]],
      ]) for (const bg of grounds) {
        const best = Math.max(...inks.map((c) => ratio(c, bg)));
        if (best < 3) faint.push(`${CHAPTERS[i].name} ${what} ${best.toFixed(2)} at hour ${hour}`);
      }
    }
  }
  assert.deepEqual(faint, []);
});

test('waiting to start changes nothing about the course', () => {
  const fly = (waitTicks) => {
    const s = createSim({ mode: 'normal', seed: 20261224, atmos: 0 });
    for (let i = 0; i < waitTicks; i++) step(s, 0);
    queueFlap(s);
    const seen = [s.y];
    while (s.score < 60) {
      s.invuln = 99; s.y = 700; s.vy = 0;
      step(s, 0);
      if (s.tick % 240 === 0) seen.push(s.gates.map((g) => g.top), s.hz.map((z) => z.y));
    }
    return seen;
  };
  assert.deepEqual(fly(1000), fly(0));
});

test('every hazard leaves a way past for as long as it is over the dove', () => {
  const need = (s) => doveH() * s.m.hit;
  const shut = [];
  for (const mode of ['normal', 'hard', 'pro']) {
    for (let i = 0; i < 60; i++) {
      const s = createSim({ mode, seed: (i * 2654435761) >>> 0, atmos: 0 });
      const w = doveW() * s.m.hit;
      const x = VW * 0.26 - w / 2;
      queueFlap(s);
      while (s.score < 100) {
        s.invuln = 99; s.y = 700; s.vy = 0;
        step(s, 0);
        const over = (b, bw) => x < b.x + bw && b.x < x + w;
        const z = s.hz.find((h) => over(h, h.w));
        if (!z) continue;
        let hi = 0;
        let lo = VH * 0.88;
        for (const g of s.gates) if (over(g, gateW())) { hi = Math.max(hi, g.top); lo = Math.min(lo, g.top + g.gap); }
        const top = z.k === 'g' ? VH * 0.88 - z.h : z.y - z.h / 2;
        const above = Math.min(top, lo) - hi;
        const below = z.k === 'g' ? 0 : lo - Math.max(z.y + z.h / 2, hi);
        if (Math.max(above, below) < need(s)) { shut.push(`${mode} ${i} at ${s.score}`); break; }
      }
    }
  }
  assert.deepEqual(shut, []);
});
