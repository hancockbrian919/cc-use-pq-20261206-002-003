import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { syncBilingualPlayer } from '../console/bilingualPlayer.js';
import { createFixture, MAIN } from './harness.js';

function sourceLine(cue, base, text, start = 0, end = 2000) {
  return { cue, base, startMs: start, endMs: end, text };
}

test('bilingual player state resumes across restart and replaces after the retention window', async t => {
  const scene = createFixture(t, { now: Date.now(), retention: 2 });
  let url = await scene.open();
  const room = scene.trust.rooms.get(MAIN);
  const file = join(scene.base, 'bilingual-screen.json');
  const sync = op => syncBilingualPlayer(file, url, scene.keys.screen, room, op);
  const editor = (action, payload, op) => scene.act('editor', MAIN, action, payload, op).result;
  const reviewer = (action, payload, op) => scene.act('independent', MAIN, action, payload, op).result;

  const s1 = editor('source-draft', sourceLine('line-one', 0, '门外有人敲门。'), 's1');
  reviewer('source-decide', { ...s1, decision: 'publish' }, 's1p');

  const initial = await sync('initial');
  assert.equal(initial.mode, 'replace');
  assert.equal(initial.entries[0].source.text, '门外有人敲门。');
  assert.equal(initial.entries[0].translation, null);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  // Add a translation so the state file holds a complete pair.
  const tr = editor('translation-draft', {
    unit: 'opening', base: 0, text: 'Someone knocks at the door.',
    covers: [{ cue: 'line-one', sourceRevision: 1, sourceDigest: s1.digest }],
  }, 't1');
  reviewer('translation-decide',
    { unit: tr.unit, revision: tr.revision, digest: tr.digest, decision: 'publish' }, 't1p');
  const paired = await sync('paired');
  assert.equal(paired.mode, 'apply');
  assert.equal(paired.entries[0].translation.text, 'Someone knocks at the door.');

  // Restart the gateway; the local state must resume incrementally and keep its pair.
  url = await scene.restart();
  const resumed = await sync('resumed');
  assert.equal(resumed.cursor.after, paired.cursor.after);
  assert.equal(resumed.entries[0].translation.unit, 'opening');

  // Drive enough new sequences to exceed retention (window = 2), then expect a
  // full replacement rather than an out-of-window delta.
  for (let revision = 2; revision <= 5; revision++) {
    const draft = editor('source-draft',
      sourceLine('line-one', revision - 1, '门外敲门声 ' + revision), 's' + revision);
    reviewer('source-decide', { ...draft, decision: 'publish' }, 's' + revision + 'p');
  }
  const caughtUp = await sync('catch-up');
  assert.equal(caughtUp.mode, 'replace');
  assert.equal(caughtUp.reason, 'behind-window');
  assert.equal(caughtUp.entries[0].source.revision, 5);
  // The old translation was invalidated by the source moves and is not replayed.
  assert.equal(caughtUp.entries[0].translation, null);
  assert.ok(!readFileSync(file, 'utf8').includes('Someone knocks at the door.'));
});
