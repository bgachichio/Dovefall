// Proves "Delete my account" on the LIVE game: node test/live-delete.mjs
//
// It runs in an empty browser, so the only account it can touch is the one it
// makes here. The name ends in .mjs, not .test.mjs, to keep it out of `npm test`.

import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const GAME = 'https://play.gachichio.org/dovefallgame/';
const API = 'https://dovefall-api.bgkaranja.workers.dev';

const proxy = process.env.HTTPS_PROXY;
let token = '';
let ask;
const browser = await chromium.launch(proxy ? { proxy: { server: proxy } } : {});
try {
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
  await page.route('https://hi.gachichio.org/**', (r) => r.abort()); // not a visitor
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const tap = (name) => page.click(`button:has-text("${name}")`);
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('dovefall.v1')));
  // From the page, as the game does: Node's own fetch gives up on a slow line.
  ask = (path, auth, method = 'GET') => page.evaluate(async ([url, auth, method]) => {
    const r = await fetch(url, { method, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
    return { status: r.status, body: await r.json() };
  }, [API + path, auth, method]);
  const onBoard = async (tag) => (await ask('/v1/board/normal?limit=100')).body.entries.some((e) => e.tag === tag);
  const fall = async () => {
    await page.waitForSelector('text=TAP TO FLAP');
    await page.locator('canvas').dispatchEvent('pointerdown');
    await page.waitForSelector('text=Fly again', { timeout: 20000 });
    await page.waitForTimeout(600);
  };

  await page.goto(GAME);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('dovefall.v1') ?? '{}').token, null, { timeout: 20000 });
  ({ token } = await saved());
  await page.fill('input', 'Delete Test');
  await tap("That's me");
  await fall(); // the lesson
  await tap('Back');
  const sent = page.waitForResponse((r) => r.url().endsWith('/v1/runs') && r.request().method() === 'POST');
  await tap('Fly');
  await fall(); // a real flight, so there is a score to delete
  assert.equal((await sent).status(), 200, 'the score was not saved');
  await tap('Back');

  const { tag, installId } = await saved();
  assert.equal((await saved()).token, token);
  const before = await ask('/v1/me', token);
  assert.equal(before.status, 200);
  console.log(`made    ${before.body.player.name} ${tag} (${before.body.player.id}), ${before.body.bests.length} best score, on the board: ${await onBoard(tag)}`);

  await tap('Settings');
  await tap('Delete my account');
  await tap('Delete it for good');
  await page.waitForSelector('text=Your account is deleted');

  const after = await ask('/v1/me', token);
  assert.deepEqual([after.status, after.body.error], [401, 'unknown_player'], 'the server still knows the account');
  assert.equal(await onBoard(tag), false, 'the name is still on the leaderboard');
  const left = await saved();
  assert.deepEqual([left.name, left.tag, left.token, left.bests, left.feathers], ['', '', '', {}, 0], 'the phone still knows the player');
  assert.notEqual(left.installId, installId);
  assert.deepEqual(errors, []);
  token = '';
  console.log('deleted: gone from the server, the leaderboard and this browser');
} finally {
  // Whatever went wrong, leave no test player on the public board.
  if (token) {
    const r = await ask('/v1/me', token, 'DELETE').catch((e) => ({ status: e.message }));
    console.log(r.status === 200 || r.status === 401 ? 'stopped early: the test account was cleaned up' : `stopped early, and "Delete Test" is still there (${r.status})`);
  }
  await browser.close();
}
