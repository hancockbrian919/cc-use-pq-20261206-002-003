import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submit } from '../console/client.js';
import { localDocument } from '../console/files.js';
import { syncBilingualPlayer, bilingualFrame } from '../console/bilingualPlayer.js';
import { credentials, provision } from '../console/provision.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';
import { stable } from '../protocol/value.js';

// End-to-end, real loopback HTTP acceptance for source-dependency based
// bilingual editing. Two source subtitles are covered by one translation line;
// a third source line is fully independent material.
function plan(now) {
  const rooms = [{ id: 'main-stage', durationMs: 30_000, retention: 8 }];
  const actors = [['editor', 'writer'], ['reviewer', 'reviewer'], ['screen', 'player'], ['manager', 'operator']];
  return {
    version: 1, service: 'micro-drama', rooms,
    principals: actors.map(([id, role]) => ({ id, name: id,
      grants: rooms.map(room => ({ room: room.id, role, from: now - 1000, until: now + 300_000 })) })),
  };
}

const base = mkdtempSync(join(tmpdir(), 'bilingual-acceptance-'));
const materials = join(base, 'materials');
const dbPath = join(base, 'gateway.db');
const screenA = join(base, 'screen-a.json');
const screenB = join(base, 'screen-b.json');
provision(plan(Date.now()), materials);
const config = localDocument(join(materials, 'directory.json'));
const trusted = directory(config);
const open = id => credentials(localDocument(join(materials, id + '.credentials.json'), { private: true }), trusted);
const keys = Object.fromEntries(['editor', 'reviewer', 'screen', 'manager'].map(id => [id, open(id)]));
const room = trusted.rooms.get('main-stage');

createService(dbPath, config);
let backing = service(dbPath);
const server = await listen(backing);
const url = server.url;
const call = (id, action, op, input) => submit(url, keys[id], room.id, action, op, input);
const sourceDraft = (op, payload) => call('editor', 'source-draft', op, payload).then(r => r.result);
const publishSource = (op, draft) => call('reviewer', 'source-decide', op, { ...draft, decision: 'publish' }).then(r => r.result);
const translationDraft = (op, payload) => call('editor', 'translation-draft', op, payload).then(r => r.result);
const publishTranslation = (op, draft) => call('reviewer', 'translation-decide', op,
  { unit: draft.unit, revision: draft.revision, digest: draft.digest, decision: 'publish' }).then(r => r.result);
const sync = (file, op, at) => syncBilingualPlayer(file, url, keys.screen, room, op).then(out =>
  at === undefined ? out : bilingualFrame(out, room, at));

function pairSummary(state) {
  return state.entries.map(e => [e.source.cue, e.source.revision, e.translation ? e.translation.unit : null]);
}

try {
  // 1. Sentence-by-sentence approval of the two original lines and the independent third.
  const s1 = await sourceDraft('s1', { cue: 'line-one', base: 0, startMs: 0, endMs: 2000, text: '门外有人敲门。' });
  await publishSource('s1p', s1);
  const s2 = await sourceDraft('s2', { cue: 'line-two', base: 0, startMs: 2000, endMs: 4000, text: '她起身去开门。' });
  await publishSource('s2p', s2);
  const s3 = await sourceDraft('s3', { cue: 'line-three', base: 0, startMs: 8000, endMs: 10000, text: '远处钟声响起。' });
  await publishSource('s3p', s3);

  // 2. One translation unit covers BOTH source revisions (the merged on-screen line),
  //    plus an independent single-sentence translation for the third line.
  const merged = await translationDraft('t1', {
    unit: 'opening-merge', base: 0, text: 'Someone knocks, and she goes to open the door.',
    covers: [
      { cue: 'line-one', sourceRevision: s1.revision, sourceDigest: s1.digest },
      { cue: 'line-two', sourceRevision: s2.revision, sourceDigest: s2.digest },
    ],
  });
  await publishTranslation('t1p', merged);
  const solo = await translationDraft('t3', {
    unit: 'distant-bell', base: 0, text: 'A bell tolls in the distance.',
    covers: [{ cue: 'line-three', sourceRevision: s3.revision, sourceDigest: s3.digest }],
  });
  await publishTranslation('t3p', solo);

  // 3. Both players synchronize before the change receipt and see identical pairs.
  const beforeA = await sync(screenA, 'before-a');
  const beforeB = await sync(screenB, 'before-b');
  assert.equal(stable(beforeA.entries), stable(beforeB.entries));
  assert.deepEqual(pairSummary(beforeA), [
    ['line-one', 1, 'opening-merge'],
    ['line-two', 1, 'opening-merge'],
    ['line-three', 1, 'distant-bell'],
  ]);
  // A frame at a programme point renders the source and its matched translation.
  const frame = await sync(screenA, 'frame-a', 1000);
  assert.equal(frame.entry.source.text, '门外有人敲门。');
  assert.equal(frame.entry.translation.text, 'Someone knocks, and she goes to open the door.');

  // 4. The first source line is approved in a new wording. The receipt names the
  //    whole merged unit as invalidated, even though line two's source is unchanged.
  const s1b = await sourceDraft('s1b', { cue: 'line-one', base: 1, startMs: 0, endMs: 2000, text: '门外忽然响起敲门声。' });
  const receipt = await publishSource('s1bp', s1b);
  assert.deepEqual(receipt.invalidatedUnits, ['opening-merge']);

  // 5. Sync both players AFTER the receipt. The merged pair is missing on BOTH
  //    covered lines (no unchanged-line endorsement), while the independent third
  //    line keeps its translation. Incremental and fresh clients converge equally.
  const afterA = await sync(screenA, 'after-a');
  const afterB = await sync(screenB, 'after-b');
  assert.equal(afterA.cursor.after, afterB.cursor.after);
  assert.deepEqual(pairSummary(afterA), pairSummary(afterB));
  assert.deepEqual(pairSummary(afterA), [
    ['line-one', 2, null],
    ['line-two', 1, null],
    ['line-three', 1, 'distant-bell'],
  ]);
  const gaps = await call('reviewer', 'bilingual-gaps', 'gaps', {});
  assert.deepEqual(gaps.result.missingTranslation.sort(), ['line-one', 'line-two']);

  // 6. Re-translation must wait until the whole covered interval is re-pinned.
  //    A unit still pinning the old line-one revision cannot be filed.
  await assert.rejects(translationDraft('stale', {
    unit: 'opening-merge', base: 1, text: 'old pin',
    covers: [
      { cue: 'line-one', sourceRevision: s1.revision, sourceDigest: s1.digest },
      { cue: 'line-two', sourceRevision: s2.revision, sourceDigest: s2.digest },
    ],
  }), { code: 'pin-stale' });

  // 7. Complete the supplementary translation against the new source group and approve it.
  const retranslated = await translationDraft('t2', {
    unit: 'opening-merge', base: 1, text: 'A sudden knock sounds at the door; she rises to answer it.',
    covers: [
      { cue: 'line-one', sourceRevision: s1b.revision, sourceDigest: s1b.digest },
      { cue: 'line-two', sourceRevision: s2.revision, sourceDigest: s2.digest },
    ],
  });
  await publishTranslation('t2p', retranslated);

  // 8. Final sync: both players render the reworded source with the NEW revision
  //    of the translation across the whole group; the independent line is untouched.
  const finalA = await sync(screenA, 'final-a');
  const finalB = await sync(screenB, 'final-b');
  assert.equal(stable(finalA.entries), stable(finalB.entries));
  assert.deepEqual(pairSummary(finalA), [
    ['line-one', 2, 'opening-merge'],
    ['line-two', 1, 'opening-merge'],
    ['line-three', 1, 'distant-bell'],
  ]);
  const opening = finalA.entries[0];
  assert.equal(opening.source.text, '门外忽然响起敲门声。');
  assert.equal(opening.translation.revision, 2);
  assert.equal(opening.translation.text, 'A sudden knock sounds at the door; she rises to answer it.');
  // The translation's declared coverage matches the exact source revisions shown.
  assert.deepEqual(opening.translation.covers, [
    { cue: 'line-one', sourceRevision: 2 },
    { cue: 'line-two', sourceRevision: 1 },
  ]);

  // 9. The independent bilingual ledger verifies the entire history.
  const health = await call('manager', 'verify', 'verify', { head: null });
  assert.equal(health.result.bilingual.sources, 3);
  assert.equal(health.result.bilingual.units, 2);
  assert.equal(health.result.bilingual.invalidations, 1);
  assert.ok(health.result.bilingual.sequence >= 1);

  process.stdout.write(stable({
    realLoopbackHttp: true,
    sentenceApprovals: 3,
    invalidatedMergedUnit: receipt.invalidatedUnits,
    missingWhileIncomplete: gaps.result.missingTranslation.sort(),
    independentLineKept: 'distant-bell',
    finalPlayedRevision: { source: opening.source.revision, translation: opening.translation.revision },
    clientsAgree: stable(finalA.entries) === stable(finalB.entries),
    ledger: health.result.bilingual,
  }) + '\n');
} finally {
  await server.close();
  backing.close();
  rmSync(base, { recursive: true, force: true });
}
