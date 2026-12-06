import assert from 'assert/strict';
import test from 'node:test';
import { createFixture, MAIN, SIDE } from './harness.js';

// ---- Synthetic two-line micro-drama plus an independent third line ----
// S1/S2 are the two original subtitles rendered as one translation line;
// S3 is fully independent material that must never be taken down with them.
const S1 = { cue: 'line-one', base: 0, startMs: 0, endMs: 2000, text: '门外有人敲门。' };
const S1B = { cue: 'line-one', base: 1, startMs: 0, endMs: 2000, text: '门外忽然响起敲门声。' };
const S2 = { cue: 'line-two', base: 0, startMs: 2000, endMs: 4000, text: '她起身去开门。' };
const S3 = { cue: 'line-three', base: 0, startMs: 8000, endMs: 10000, text: '远处钟声响起。' };

const MERGED_TEXT = 'Someone knocks, and she goes to open the door.';
const REVISED_TEXT = 'A sudden knock sounds at the door; she rises to answer it.';
const SOLO_TEXT = 'A bell tolls in the distance.';

function sourceDraft(scene, payload, op) {
  return scene.act('editor', MAIN, 'source-draft', payload, op).result;
}
function publishSource(scene, draft, op) {
  scene.act('independent', MAIN, 'source-decide', { ...draft, decision: 'publish' }, op);
  return draft;
}
function translationDraft(scene, payload, op) {
  return scene.act('editor', MAIN, 'translation-draft', payload, op).result;
}
function publishTranslation(scene, draft, op) {
  scene.act('independent', MAIN, 'translation-decide',
    { unit: draft.unit, revision: draft.revision, digest: draft.digest, decision: 'publish' }, op);
  return draft;
}
function bilingual(scene, cursor = { after: null, token: null }, room = MAIN) {
  return scene.act('screen', room, 'bilingual-playback', cursor, undefined, room).result;
}

test('source lines are drafted and approved sentence by sentence with exact revisions', t => {
  const scene = createFixture(t);
  const d1 = sourceDraft(scene, S1, 's1-draft');
  assert.equal(d1.revision, 1);
  // A decision must bind the exact digest; a tampered digest is rejected.
  assert.throws(() => scene.act('independent', MAIN, 'source-decide',
    { ...d1, digest: 'a'.repeat(64), decision: 'publish' }, 'bad'), { code: 'source-binding' });
  // A writer without the reviewer grant is refused by authorization.
  assert.throws(() => scene.act('editor', MAIN, 'source-decide',
    { ...d1, decision: 'publish' }, 'self'), { code: 'forbidden' });
  // A reviewer who is the same responsible owner still cannot review their own work.
  assert.throws(() => scene.act('same-owner', MAIN, 'source-decide',
    { ...d1, decision: 'publish' }, 'same'), { code: 'separation' });
  const publishOne = scene.act('independent', MAIN, 'source-decide',
    { ...d1, decision: 'publish' }, 's1-publish').result;
  assert.equal(publishOne.sequence, 1);
  const d2 = sourceDraft(scene, S2, 's2-draft');
  publishSource(scene, d2, 's2-publish');
  const view = bilingual(scene);
  assert.equal(view.entries.length, 2);
  assert.deepEqual(view.entries.map(e => e.translation), [null, null]);
  assert.equal(view.entries[0].source.text, S1.text);
});

test('one translation unit pins the exact source interval it covers across two sentences', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const unit = {
    unit: 'opening-merge', base: 0, text: MERGED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  };
  const drafted = translationDraft(scene, unit, 't-draft');
  assert.deepEqual(drafted.covers.map(c => c.cue), ['line-one', 'line-two']);
  // A pin whose digest does not match the named source revision cannot be filed.
  assert.throws(() => translationDraft(scene,
    { ...unit, unit: 'broken', covers: [{ ...unit.covers[0], sourceDigest: 'b'.repeat(64) }] }, 'bad-pin'),
    { code: 'pin-binding' });
  // After a new source revision is approved, a pin naming the old revision is stale.
  const revised = sourceDraft(scene, S1B, 's1b-draft');
  const revisionPublish = publishSource(scene, revised, 's1b-publish');
  assert.equal(revisionPublish.revision, 2);
  assert.throws(() => translationDraft(scene,
    { ...unit, unit: 'stale-pin' }, 'stale'), { code: 'pin-stale' });
});

test('revising one source withdraws the whole merged translation, including the unchanged half', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const d3 = publishSource(scene, sourceDraft(scene, S3, 's3'), 's3p');
  const merged = translationDraft(scene, {
    unit: 'opening-merge', base: 0, text: MERGED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  }, 't1');
  publishTranslation(scene, merged, 't1p');
  // Independent third line gets its own single-sentence translation.
  const solo = translationDraft(scene, {
    unit: 'distant-bell', base: 0, text: SOLO_TEXT,
    covers: [{ cue: 'line-three', sourceRevision: d3.revision, sourceDigest: d3.digest }],
  }, 't3');
  publishTranslation(scene, solo, 't3p');

  const before = bilingual(scene);
  assert.equal(before.entries[0].translation.text, MERGED_TEXT);
  assert.equal(before.entries[2].translation.text, SOLO_TEXT);

  // Approve the reworded first source line. The receipt reports the invalidation.
  const revisedDraft = sourceDraft(scene, S1B, 's1b');
  const revised = scene.act('independent', MAIN, 'source-decide',
    { ...revisedDraft, decision: 'publish' }, 's1bp').result;
  assert.deepEqual(revised.invalidatedUnits, ['opening-merge']);

  const after = bilingual(scene);
  const one = after.entries.find(e => e.source.cue === 'line-one');
  const two = after.entries.find(e => e.source.cue === 'line-two');
  const three = after.entries.find(e => e.source.cue === 'line-three');
  // New meaning on line one, and line two (unchanged source) both lose the
  // translation: the unchanged sentence must not back a now-mismatched pair.
  assert.equal(one.source.revision, 2);
  assert.equal(one.translation, null);
  assert.equal(two.translation, null);
  // The fully independent third line keeps its translation.
  assert.equal(three.translation.text, SOLO_TEXT);
  // Readiness explicitly reports where the matching translation is missing.
  const gaps = scene.act('independent', MAIN, 'bilingual-gaps', {}, 'gaps').result;
  assert.deepEqual(gaps.missingTranslation.sort(), ['line-one', 'line-two']);
});

test('the group waits until the whole covered interval is re-translated and re-approved', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const merged = translationDraft(scene, {
    unit: 'opening-merge', base: 0, text: MERGED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  }, 't1');
  publishTranslation(scene, merged, 't1p');
  const revised = publishSource(scene, sourceDraft(scene, S1B, 's1b'), 's1bp');

  // Re-translate only against the changed first line. A unit covering just
  // line-one cannot be paired while the old merged unit's other half is gone,
  // but more importantly the new merged unit must cover BOTH lines together.
  const partial = translationDraft(scene, {
    unit: 'opening-merge', base: 1, text: REVISED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: revised.revision, sourceDigest: revised.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  }, 't2');
  // Until this new revision is approved, both lines still show no translation.
  assert.deepEqual(bilingual(scene).entries.map(e => e.translation), [null, null]);
  const approved = publishTranslation(scene, partial, 't2p');
  assert.ok(approved.covers.length === 2);
  const restored = bilingual(scene);
  assert.equal(restored.entries[0].translation.revision, 2);
  assert.equal(restored.entries[0].translation.text, REVISED_TEXT);
  // The single unit supplies the same translation to both covered cues.
  assert.equal(restored.entries[1].translation.unit, 'opening-merge');
});

test('two live translation units can never cover the same source cue', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const first = translationDraft(scene, {
    unit: 'unit-a', base: 0, text: 'Knock. She opens it.',
    covers: [{ cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest }],
  }, 'a');
  publishTranslation(scene, first, 'ap');
  const competing = translationDraft(scene, {
    unit: 'unit-b', base: 0, text: 'A knock; she answers the door.',
    covers: [{ cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest }],
  }, 'b');
  assert.throws(() => publishTranslation(scene, competing, 'bp'), { code: 'coverage-overlap' });
});

test('every client at one playback point receives the same corresponding pair set', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const merged = translationDraft(scene, {
    unit: 'opening-merge', base: 0, text: MERGED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  }, 't1');
  publishTranslation(scene, merged, 't1p');
  // Two independent clients (fresh cursors) get byte-identical snapshots.
  const clientA = bilingual(scene);
  const clientB = bilingual(scene);
  assert.equal(JSON.stringify(clientA.entries), JSON.stringify(clientB.entries));
  assert.equal(clientA.cursor.after, clientB.cursor.after);
  // After the source change, an incremental client and a fresh (replace) client
  // converge to the same head and the same missing-translation projection.
  publishSource(scene, sourceDraft(scene, S1B, 's1b'), 's1bp');
  const delta = bilingual(scene, clientA.cursor);
  assert.equal(delta.mode, 'apply');
  const replaced = bilingual(scene);
  assert.equal(delta.cursor.after, replaced.cursor.after);
  const deltaPairs = delta.changes.map(c => [c.cue, c.entry?.translation?.unit ?? null]).sort();
  const replacePairs = replaced.entries.map(e => [e.source.cue, e.translation?.unit ?? null]).sort();
  assert.deepEqual(deltaPairs, replacePairs);
});

test('bilingual ledger reconciles the full source/translation history', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const merged = translationDraft(scene, {
    unit: 'opening-merge', base: 0, text: MERGED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  }, 't1');
  publishTranslation(scene, merged, 't1p');
  publishSource(scene, sourceDraft(scene, S1B, 's1b'), 's1bp');
  const health = scene.audit();
  assert.equal(health.bilingual.sourceEditions, 3);
  assert.equal(health.bilingual.translationEditions, 1);
  assert.equal(health.bilingual.invalidations, 1);
  // s1 publish, s2 publish, translation publish, s1b reword publish = 4 sequences.
  assert.equal(health.bilingual.sequence, 4);
});

test('rejecting a source or translation leaves the current projection untouched', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const rejected = sourceDraft(scene, { ...S1B, base: 1 }, 's1b-reject-draft');
  const decision = scene.act('independent', MAIN, 'source-decide',
    { ...rejected, decision: 'reject' }, 's1b-reject').result;
  assert.equal(decision.sequence, null);
  const view = bilingual(scene);
  assert.equal(view.entries[0].source.revision, 1);
  assert.equal(view.cursor.after, 1);
});

test('a blocked author cannot have pending bilingual work approved', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const pending = translationDraft(scene, {
    unit: 'opening', base: 0, text: MERGED_TEXT,
    covers: [{ cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest }],
  }, 'tpending');
  scene.act('manager', MAIN, 'block', { principal: 'editor', reason: 'lost-device' }, 'block-editor');
  assert.throws(() => publishTranslation(scene, pending, 'tp'), { code: 'author-blocked' });
  assert.deepEqual(bilingual(scene).entries[0].translation, null);
});

test('reviewer inspection reports exact coverage and which pins went stale', t => {
  const scene = createFixture(t);
  const d1 = publishSource(scene, sourceDraft(scene, S1, 's1'), 's1p');
  const d2 = publishSource(scene, sourceDraft(scene, S2, 's2'), 's2p');
  const merged = translationDraft(scene, {
    unit: 'opening-merge', base: 0, text: MERGED_TEXT,
    covers: [
      { cue: 'line-one', sourceRevision: d1.revision, sourceDigest: d1.digest },
      { cue: 'line-two', sourceRevision: d2.revision, sourceDigest: d2.digest },
    ],
  }, 't1');
  publishTranslation(scene, merged, 't1p');
  publishSource(scene, sourceDraft(scene, S1B, 's1b'), 's1bp');
  const inspected = scene.act('independent', MAIN, 'translation-inspect',
    { unit: 'opening-merge', revision: 1 }, 'inspect').result;
  assert.equal(inspected.active, false);
  assert.equal(inspected.canPublish, false);
  assert.deepEqual(inspected.staleCues, ['line-one']);
  assert.deepEqual(inspected.covers.map(c => [c.cue, c.current]),
    [['line-one', false], ['line-two', true]]);
});
