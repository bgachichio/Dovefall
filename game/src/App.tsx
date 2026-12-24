// The state machine and the seam between the 120 Hz loop and React.
//
// The sim lives in a ref and is mutated by the loop; React never owns it and
// never waits on it. What React does own is which screen is up and the handful
// of numbers the HUD prints, and those are pushed in at most once a frame from
// values that have actually changed.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  canRestart, continueRun, createSim, isKids, replayBlob, VH,
  type Sim,
} from './engine/sim.ts';
import { dailySeed, randomSeed, seedCode, todayKey } from './engine/rng.ts';
import { attachInput, startLoop } from './engine/loop.ts';
import { burst } from './engine/fx.ts';
import { DAILY_MODE, SW_COUNTDOWN_S, VERSION } from './engine/constants.ts';
import * as api from './net/api.ts';
import { bestFor, load, recordRun, save, setSetting } from './store.ts';
import { Hud, CountdownOverlay } from './ui/Hud.tsx';
import { DeathPanel } from './ui/Death.tsx';
import { Account, Credits, Deleted, Leaderboard, NameScreen, Pause, Privacy, Respawns, Settings, Title, Wardrobe } from './ui/Screens.tsx';
import { buzz, gatePitch, play as playSound } from './audio.ts';
import { applyChrome, watchSystemTheme } from './chrome.ts';
import { claimRun, persistRun, takeRun } from './deadrun.ts';

type Route = 'title' | 'name' | 'run' | 'board' | 'settings' | 'credits' | 'wardrobe' | 'account' | 'respawns' | 'privacy' | 'deleted';

/**
 * Was this page load the redirect back from Paystack's hosted page?
 *
 * Paystack's own "Redirect after payment" setting is a fixed URL configured
 * once in their dashboard, not something this app generates per-visit — so
 * the marker it carries is a plain, static `?paid=1`, and the whole contract
 * with that dashboard setting is "end the URL in that querystring". Read
 * once, at the top of boot, and stripped immediately: a marker left in the
 * URL would fire again on every refresh, not just the one that earned it.
 */
function consumePaidMarker(): boolean {
  if (typeof location === 'undefined') return false;
  const url = new URL(location.href);
  if (!url.searchParams.has('paid')) return false;
  url.searchParams.delete('paid');
  history.replaceState(null, '', url.pathname + url.search + url.hash);
  return true;
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const stored = load();
  // Computed once, at mount, never re-derived: a later render must not see
  // this go true again just because something else touched the URL.
  const [justPaid] = useState(consumePaidMarker);
  // A run that died and went to buy a heart, handed back to a fresh boot. Not
  // only on the redirect: a player who comes back by reopening the app, or whose
  // tab was reloaded, is waiting for the same thing — see deadrun.ts.
  const [restored] = useState(takeRun);
  const simRef = useRef<Sim | null>(restored);
  const [route, setRoute] = useState<Route>(
    restored?.phase === 'play' ? 'run'
      : justPaid || restored ? 'respawns'
        : stored.tutorialDone ? 'title' : 'name',
  );
  /** The listeners below are created once; this is how they read the live route. */
  const routeRef = useRef<Route>(route);
  routeRef.current = route;
  // Tally counts each screen as a page. Screen names only, never anything the player typed.
  useEffect(() => { window.tally?.page(`/${route}`); }, [route]);
  const [phase, setPhase] = useState<'ready' | 'play' | 'dead'>(restored?.phase ?? 'ready');
  const [score, setScore] = useState(restored?.score ?? 0);
  const [countdown, setCountdown] = useState(0);
  const [paused, setPaused] = useState(restored?.phase === 'play');
  const pausedRef = useRef(restored?.phase === 'play');
  const [muted, setMutedState] = useState(!stored.settings.sfx);
  const [respawns, setRespawns] = useState(stored.respawns);
  const [streaks, setStreaks] = useState({ play: stored.playStreak, daily: stored.dailyStreak });
  const [isPb, setIsPb] = useState(false);
  const [lastStreak, setLastStreak] = useState<api.Streak | null>(null);
  /** The mode this player is known to hold a top-ten place in. */
  const [top10, setTop10] = useState<string | null>(null);
  const [earned, setEarned] = useState(0);
  // Config.RESTART_MS. For a third of a second after a death nothing on the
  // panel responds: the tap that killed you is still in the air, and nobody
  // wants to lose the score they have not finished reading.
  const [armed, setArmed] = useState(false);

  const mode = simRef.current?.mode ?? stored.settings.mode;
  const best = bestFor(mode);
  // Read inside the loop's callbacks, which are created once.
  const bestRef = useRef(best);
  bestRef.current = best;

  // A handle on the live sim, for automated play. Localhost only — the same
  // rule as the API override, and for the same reason: on a real host this
  // would hand a cheat a steering wheel, and the server's plausibility bounds
  // are a floor, not a fence.
  useEffect(() => {
    if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return;
    (window as unknown as { __dovefall?: unknown }).__dovefall = {
      sim: () => simRef.current,
      route: () => route,
    };
  }, [route]);

  // ---------------------------------------------------------------- boot
  useEffect(() => {
    applyChrome();
    // Taking it cleared it. Keep a copy until the run is resumed or dropped, so
    // a second reload while the payment is still landing does not lose it.
    if (restored) persistRun(restored);
    return watchSystemTheme();
  }, []);

  useEffect(() => {
    if (!api.online()) return;
    api.me()
      .then((m) => {
        void api.flushRuns();
        setRespawns(m.respawns ?? 0);
        if (m.streaks) {
          setStreaks({ play: m.streaks.play.current, daily: m.streaks.daily.current });
          save({ playStreak: m.streaks.play.current, dailyStreak: m.streaks.daily.current });
        }
      })
      .catch(() => { /* offline is a supported state, not an error */ });
  }, []);

  // ------------------------------------------------------------- the loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    const stage = stageRef.current;
    if (!canvas || !frame || !stage) return;
    const handle = startLoop({
      canvas,
      frame,
      stage,
      getSim: () => (routeRef.current === 'run' ? simRef.current : null),
      getSkin: () => load().settings.skin,
      paused: () => pausedRef.current,
      onEvents: (events, s) => {
        for (const e of events) {
          if (e === 'gate') {
            playSound('gate', gatePitch(s.score));
            buzz(8);
            // Game.gd rings the personal-best chime the moment you pass it,
            // not on the death panel. That is the moment it means something.
            if (s.score === bestRef.current + 1 && bestRef.current > 0) playSound('pb');
          } else if (e === 'death') {
            playSound('death');
            buzz(20);
            burst(s, 'death', load().settings.skin);
          } else if (e === 'close') {
            playSound('close');
            burst(s, 'close', load().settings.skin);
          } else if (e === 'continue') {
            playSound('pb');
          } else {
            playSound(e);
          }
        }
      },
      onFrame: (s) => {
        setPhase((p) => (p === s.phase ? p : s.phase));
        setScore((n) => (n === s.score ? n : s.score));
        // The 0.05s tolerance throttles re-renders during the visible count,
        // but must never swallow the transition TO zero: once the displayed
        // value is already inside that tolerance of a target that only ever
        // shrinks toward zero, the diff can never grow back past 0.05 to
        // trigger the update that would actually clear the overlay.
        setCountdown((c) => {
          if (s.countdown === 0) return c === 0 ? c : 0;
          return Math.abs(c - s.countdown) < 0.05 ? c : s.countdown;
        });
      },
    });
    const ro = new ResizeObserver(() => handle.resize());
    ro.observe(frame);
    window.addEventListener('resize', handle.resize);
    // The flap's sound and buzz fire HERE, on the input event, exactly as
    // Game.gd did — deferring them to the tick adds up to 8 ms of latency for
    // nothing, and in a one-touch game that is the whole feel.
    const detach = attachInput(
      frame,
      // Null once dead, so Space and Enter reach the panel's own buttons.
      () => (pausedRef.current || routeRef.current !== 'run' || simRef.current?.phase === 'dead'
        ? null : simRef.current),
      () => {
        playSound('flap');
        buzz(12);
        if (simRef.current) burst(simRef.current, 'flap', load().settings.skin);
      },
    );
    return () => {
      detach();
      ro.disconnect();
      window.removeEventListener('resize', handle.resize);
      handle.stop();
    };
  }, []);

  // The phone's own Back gesture, which on a web game otherwise closes the tab
  // mid-run. One sentinel entry is pushed and immediately re-pushed on every
  // pop, so the browser always has something to go back TO and we get to decide
  // what that means. Only when the player is already at the title — the one
  // screen where leaving is what they meant — is the pop allowed through.
  useEffect(() => {
    history.pushState({ dovefall: true }, '');
    const pop = () => {
      const atRoot = routeRef.current === 'title' || routeRef.current === 'deleted';
      if (atRoot) { history.back(); return; }
      history.pushState({ dovefall: true }, '');
      if (routeRef.current === 'run') {
        if (pausedRef.current) { resume(); return; }
        if (simRef.current?.phase === 'play') { doPause(); return; }
        leave();
        return;
      }
      back();
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A run must never continue while the phone is in someone's pocket.
  useEffect(() => {
    const hide = () => { if (document.hidden) doPause(); };
    const escape = (e: KeyboardEvent) => {
      if (e.code !== 'Escape' || routeRef.current !== 'run') return;
      if (pausedRef.current) resume(); else doPause();
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', doPause);
    window.addEventListener('blur', doPause);
    window.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', doPause);
      window.removeEventListener('blur', doPause);
      window.removeEventListener('keydown', escape);
    };
  }, []);

  useEffect(() => {
    if (phase !== 'dead') { setArmed(false); return; }
    const s = simRef.current;
    if (!s) return;
    const wait = Math.max(0, 320 - (performance.now() - s.diedAt));
    if (canRestart(s, performance.now())) { setArmed(true); return; }
    const id = setTimeout(() => setArmed(true), wait);
    return () => clearTimeout(id);
  }, [phase]);

  const doPause = useCallback(() => {
    const s = simRef.current;
    if (s?.phase !== 'play' || pausedRef.current) return;
    pausedRef.current = true;
    setPaused(true);
    persistRun(s);
  }, []);
  /** Back into a moving world, with the same three beats a heart gives. */
  const resume = useCallback(() => {
    if (!claimRun()) { backToTitle(); return; }
    if (simRef.current?.phase === 'play') simRef.current.countdown = SW_COUNTDOWN_S;
    pausedRef.current = false;
    setPaused(false);
  }, []);

  // --------------------------------------------------------------- runs
  const startRun = useCallback((opts: { daily?: boolean; tutorial?: boolean } = {}) => {
    window.tally?.click(opts.tutorial ? 'tutorial' : opts.daily ? 'daily' : 'run-start');
    const s = load();
    const seed = opts.daily ? dailySeed(todayKey()) : randomSeed();
    simRef.current = createSim({
      mode: opts.daily ? DAILY_MODE : s.settings.mode,
      seed,
      daily: opts.daily,
      tutorial: opts.tutorial,
      atmos: s.settings.atmos,
    });
    claimRun();
    // Back at the title may have used up the entry that catches the Back gesture.
    if (!history.state?.dovefall) history.pushState({ dovefall: true }, '');
    setIsPb(false);
    setLastStreak(null);
    setPhase('ready');
    setScore(0);
    pausedRef.current = false;
    setPaused(false);
    stackRef.current = [];
    setRoute('run');
  }, []);

  // Bank on death, or on leaving a flight early. Fire and forget: the local best
  // is already written.
  //
  // A restored dead run already went through this once, before the trip to
  // Paystack and back — recordRun() already banked its feathers, and the
  // server already has it. Seeding this to the restored diedAt is what
  // stops the exact same death from being recorded and submitted twice.
  const submitted = useRef(restored?.phase === 'dead' ? restored.diedAt : 0);
  const bank = (s: Sim) => {
    const pb = recordRun(s.mode, s.score, s.feathers);
    setEarned(s.feathers);
    s.feathers = 0; // banked: a continued run must not pay out the same ones again
    setIsPb(pb);
    if (s.tutorial) { save({ tutorialDone: true }); return; }
    // Kids mode is not on the ladder and never touches the network. A child's
    // play should not create an account record, a rank, or a rejected request.
    if (isKids(s.mode)) return;

    api.submitRun({
      mode: s.mode,
      score: s.score,
      duration_ms: Math.max(1, Math.round(s.tick * (1000 / 120))),
      seed: seedCode(s.seed),
      is_daily: s.daily,
      flap_ticks: replayBlob(s),
      playfield_h: VH,
      respawn_used: s.respawnUsed,
      assist_active: s.assist > 0,
      build: `web-${VERSION}`,
    }).then((r) => {
      if (r.streaks) {
        setStreaks({ play: r.streaks.play.current, daily: r.streaks.daily.current });
        save({ playStreak: r.streaks.play.current, dailyStreak: r.streaks.daily.current });
        setLastStreak(r.streaks.play);
      }
      if (r.personal_best) setTop10(r.top_ten ? s.mode : null);
    }).catch(() => { /* the score is safe on this phone */ });
  };
  useEffect(() => {
    const s = simRef.current;
    if (!s || phase !== 'dead' || submitted.current === s.diedAt) return;
    submitted.current = s.diedAt;
    bank(s);
  }, [phase]);

  // Where Back goes.
  //
  // This was one remembered screen, which is enough for title → settings and
  // wrong for everything else: title → settings → credits pushed 'settings'
  // into the slot, Back from credits returned to settings and left the slot
  // reading 'settings', so Back on settings went to settings — a button that
  // visibly did nothing. A stack is the honest structure; the mistake was
  // storing a place instead of a path.
  const stackRef = useRef<Route[]>(restored?.phase === 'dead' ? ['run'] : []);
  const go = useCallback((to: string) => {
    // Read the current route from the ref and push OUTSIDE the updater. React
    // is allowed to call a state updater more than once for a single update,
    // and it does; a `push` in there quietly doubled the stack and sent Back to
    // the wrong screen. State updaters have to be pure — this is what that
    // rule is protecting.
    const cur = routeRef.current;
    if (cur === to) return;
    stackRef.current.push(cur);
    // A player who wanders settings → credits → settings → credits should not
    // have to tap Back eight times to reach the sky again.
    if (stackRef.current.length > 8) stackRef.current.shift();
    routeRef.current = to as Route;
    setRoute(to as Route);
    // The Settings screen writes sfx straight to the store, not to this
    // component's state — resync on every navigation so the HUD's mute icon
    // can never show a run left over from before a visit to Settings.
    setMutedState(!load().settings.sfx);
  }, []);
  const back = useCallback(() => {
    const to = stackRef.current.pop() ?? 'title';
    routeRef.current = to;
    setRoute(to);
    setMutedState(!load().settings.sfx);
  }, []);
  const backToTitle = () => {
    pausedRef.current = false;
    setPaused(false);
    simRef.current = null;
    stackRef.current = [];
    routeRef.current = 'title';
    setRoute('title');
    setMutedState(!load().settings.sfx);
  };

  /** Leaving on purpose. A flight still in the air keeps what it has earned. */
  const leave = () => {
    const s = simRef.current;
    if (claimRun() && s && s.phase !== 'dead' && (s.tutorial || s.score > 0)) bank(s);
    backToTitle();
  };

  const onRespawn = useCallback(() => {
    const s = simRef.current;
    if (s?.phase !== 'dead') return; // the second half of a double tap
    if (!claimRun()) { backToTitle(); return; }
    if (s.tutorial) { s.tutRespawns -= 1; continueRun(s); return; }
    // Free, always, in kids mode. Nothing a six-year-old does in this game
    // should end with a request for money.
    if (isKids(s.mode)) { continueRun(s); return; }
    if (respawns <= 0) { persistRun(s); go('respawns'); return; }
    setRespawns((n) => n - 1);
    api.spendRespawn().then((r) => setRespawns(r.respawns)).catch(() => { /* offline: allow it */ });
    continueRun(s);
  }, [respawns, go]);

  // Fires the moment a payment credits hearts — from any path that notices
  // it (the same-tab redirect, the background poll, a regained tab, or a
  // manual "I've paid" tap). If that credit landed while the death panel was
  // sitting on zero hearts (the only reason this screen offers buying more
  // mid-run), the point of paying was to keep flying — so resume right into
  // it, the same one-heart spend and countdown "Keep flying" would have
  // triggered, instead of making them tap Back and then Keep flying by hand.
  // `s` covers both shapes of that run: still in memory (never left this
  // tab), or handed back by deadrun.ts after the "Pay with Paystack" redirect
  // reloaded the page out from under it. Either way the route goes straight
  // to 'run', not through back() — the redirect's own boot never pushed
  // anything onto the stack for it to pop. Reached from Settings with no
  // run in progress, `s` is null and this is a no-op beyond the balance
  // update, which is exactly right.
  const onCredited = useCallback((newBalance: number, paid: boolean) => {
    setRespawns(newBalance);
    if (paid) window.tally?.click('purchased'); // hearts were credited: a paying customer, the strongest proof Tally can record
    const s = simRef.current;
    // A slow reply can land after the player has left for another run.
    if (!s || s.phase !== 'dead' || routeRef.current !== 'respawns') return;
    if (!claimRun()) { backToTitle(); return; }
    stackRef.current = [];
    routeRef.current = 'run';
    setRoute('run');
    setRespawns((n) => Math.max(0, n - 1));
    api.spendRespawn().then((r) => setRespawns(r.respawns)).catch(() => { /* offline: allow it */ });
    continueRun(s);
  }, []);

  // ---------------------------------------------------------------- view
  const sim = simRef.current;
  const showGame = route === 'run';

  return (
    <div className="relative h-full w-full overflow-hidden bg-ink">
      {/* The frame is the whole visible area and paints the surround in the
          chapter's sky; the stage is exactly the fitted playfield. The HUD
          lives inside the stage so it stays with the game on a wide screen
          rather than spreading to the window edges. */}
      <div
        ref={frameRef}
        className="sky absolute inset-0 touch-none flex items-center justify-center overflow-hidden"
        style={{ visibility: showGame ? 'visible' : 'hidden' }}
      >
        <div ref={stageRef} className="relative">
          <canvas ref={canvasRef} />
          {sim && (
            <Hud
              sim={sim}
              score={score}
              best={best}
              streak={streaks.play}
              top10={top10 === sim.mode}
              muted={muted}
              onMute={() => { const m = !muted; setMutedState(m); setSetting('sfx', !m); }}
              onPause={doPause}
            />
          )}
          {countdown > 0 && <CountdownOverlay seconds={countdown} />}
        </div>

        {/* These dim the whole frame, letterbox included — a bright bar above
            a death panel reads as a bug. Their content is max-width-centred,
            so they look the same on a phone and on a laptop. */}
        {sim && phase === 'dead' && !paused && (
          <DeathPanel
            sim={sim}
            best={best}
            isPb={isPb}
            top10={top10 === sim.mode}
            earned={earned}
            streak={lastStreak}
            respawns={respawns}
            tutorial={sim.tutorial}
            armed={armed}
            name={stored.name}
            tag={stored.tag}
            onRetry={() => startRun({ daily: sim.daily })}
            onHome={leave}
            onRespawn={onRespawn}
            onBuy={() => { window.tally?.click('buy-hearts'); persistRun(sim); go('respawns'); }}
          />
        )}
        {paused && (
          <Pause
            onResume={resume}
            onQuit={leave}
            go={go}
          />
        )}
      </div>
      {route === 'name' && (
        <NameScreen onDone={() => { save({ tutorialDone: false }); startRun({ tutorial: true }); }} go={go} />
      )}
      {route === 'title' && (
        <Title
          streak={streaks}
          onPlay={() => startRun()}
          onDaily={() => startRun({ daily: true })}
          go={go}
        />
      )}
      {route === 'board' && <Leaderboard onBack={back} />}
      {route === 'respawns' && <Respawns onBack={back} justPaid={justPaid} waiting={sim?.phase === 'dead'} onCredited={onCredited} />}
      {route === 'settings' && <Settings onBack={back} go={go} />}
      {route === 'account' && <Account onBack={back} />}
      {route === 'deleted' && <Deleted />}
      {route === 'privacy' && <Privacy onBack={back} />}
      {route === 'wardrobe' && <Wardrobe onBack={back} />}
      {route === 'credits' && <Credits onBack={back} />}
    </div>
  );
}
