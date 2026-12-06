import { append } from '../journal/audit.js';
import { enumOf, hex, insist, integer, shape, slug } from '../protocol/value.js';
import { loadSourceEdition, sourceCueState } from './source.js';
import {
  coveringUnits, loadPins, loadTranslationEdition, pinIsCurrent, stalePins,
  translationUnitState, verifyTranslationDigest,
} from './translation.js';

function nextBilingualSequence(q, room) {
  const result = q.get('UPDATE bilingual_sequence SET sequence=sequence+1 WHERE room=? RETURNING sequence', room);
  insist(result, 'room-integrity', 'Programme room is absent from the bilingual ledger', 500);
  return result.sequence;
}

function recordOutput(q, room, sequence, cue, now) {
  q.run('INSERT INTO bilingual_output VALUES (?,?,?,?)', room, sequence, cue, now);
}

// Every committed change is emitted once per affected source cue under one room
// sequence. A snapshot/delta at a given sequence is therefore a single immutable
// view that every client converges to.
function commit(q, room, cues, now) {
  const ordered = [...new Set(cues)].sort();
  const sequence = nextBilingualSequence(q, room);
  for (const cue of ordered) recordOutput(q, room, sequence, cue, now);
  return sequence;
}

// Mark every active unit that pins a now-superseded source revision inactive.
// The whole unit (including cues whose source did not change) is withdrawn: an
// unchanged source line must not back a translation whose other half moved.
// Returns every source cue whose bilingual projection therefore changed.
function invalidateDependents(q, room, changedCue, now) {
  const rows = q.all(`SELECT DISTINCT u.unit, te.revision FROM translation_units u
    JOIN translation_pins p ON p.room=u.room AND p.unit=u.unit
    JOIN translation_editions te ON te.room=u.room AND te.unit=u.unit AND te.revision=u.published
    WHERE u.room=? AND u.active=1 AND p.cue=?`, room, changedCue);
  const affectedUnits = [];
  const affectedCues = [];
  for (const row of rows) {
    const pins = loadPins(q, room, row.unit, row.revision);
    const stale = stalePins(q, room, pins);
    if (stale.length > 0) {
      q.run('UPDATE translation_units SET active=0 WHERE room=? AND unit=?', room, row.unit);
      affectedUnits.push(row.unit);
      for (const pin of pins) affectedCues.push(pin.cue);
      append(q, room, now, 'system', 'translation-invalidated', row.unit,
        { revision: row.revision, cue: changedCue, stale: stale.map(pin => pin.cue) });
    }
  }
  return { affectedUnits, affectedCues };
}

export function decideSource(q, room, actor, owner, raw, now) {
  shape(raw, ['cue', 'revision', 'digest', 'decision'], 'source decision');
  const cue = slug(raw.cue, 'cue');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'source revision');
  const fingerprint = hex(raw.digest, 'source revision digest');
  const decision = enumOf(raw.decision, ['publish', 'reject'], 'decision');
  const state = sourceCueState(q, room.id, cue);
  insist(state.latest === revision, 'source-revision-conflict', 'This source draft is no longer the latest', 409);
  const edition = loadSourceEdition(q, room.id, cue, revision);
  insist(edition.digest === fingerprint, 'source-binding', 'Decision references different source content', 409);
  insist(edition.owner !== owner, 'separation', 'The author cannot review their own source line', 403);
  insist(!q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?', room.id, edition.author),
    'author-blocked', 'The draft author is blocked in this room', 409);
  insist(!q.get('SELECT 1 FROM source_reviews WHERE room=? AND cue=? AND revision=?', room.id, cue, revision),
    'decision-conflict', 'This source revision was already decided', 409);
  q.run('INSERT INTO source_reviews VALUES (?,?,?,?,?,?,?)', room.id, cue, revision, fingerprint, actor, now, decision);
  let sequence = null;
  let invalidated = [];
  if (decision === 'publish') {
    q.run('UPDATE source_cues SET published=? WHERE room=? AND cue=?', revision, room.id, cue);
    const dependent = invalidateDependents(q, room.id, cue, now);
    invalidated = dependent.affectedUnits;
    // Emit one sequence covering the changed cue and every cue whose paired
    // translation was withdrawn, so incremental clients converge to the snapshot.
    sequence = commit(q, room.id, [cue, ...dependent.affectedCues], now);
  }
  append(q, room.id, now, actor, decision === 'publish' ? 'source-publish' : 'source-reject', cue,
    { revision, digest: fingerprint, sequence, invalidatedUnits: decision === 'publish' ? invalidated : [] });
  return { cue, revision, decision, sequence, invalidatedUnits: invalidated };
}

export function decideTranslation(q, room, actor, owner, raw, now) {
  shape(raw, ['unit', 'revision', 'digest', 'decision'], 'translation decision');
  const unit = slug(raw.unit, 'translation unit');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'translation revision');
  const fingerprint = hex(raw.digest, 'translation revision digest');
  const decision = enumOf(raw.decision, ['publish', 'reject'], 'decision');
  const state = translationUnitState(q, room.id, unit);
  insist(state.latest === revision, 'translation-revision-conflict',
    'This translation draft is no longer the latest', 409);
  const edition = verifyTranslationDigest(q, room.id, loadTranslationEdition(q, room.id, unit, revision));
  insist(edition.digest === fingerprint, 'translation-binding', 'Decision references different translation content', 409);
  insist(edition.owner !== owner, 'separation', 'The author cannot review their own translation', 403);
  insist(!q.get('SELECT 1 FROM blocked WHERE room=? AND principal=?', room.id, edition.author),
    'author-blocked', 'The draft author is blocked in this room', 409);
  insist(!q.get('SELECT 1 FROM translation_reviews WHERE room=? AND unit=? AND revision=?',
    room.id, unit, revision), 'decision-conflict', 'This translation revision was already decided', 409);
  q.run('INSERT INTO translation_reviews VALUES (?,?,?,?,?,?,?)',
    room.id, unit, revision, fingerprint, actor, now, decision);
  let sequence = null;
  if (decision === 'publish') {
    // A translation is publishable only while every pin still names the current
    // source revision, and no other live unit covers those cues. The group must
    // be complete and current at the instant of approval.
    const stale = stalePins(q, room.id, edition.pins);
    insist(stale.length === 0, 'source-moved',
      'Covered source changed; the translation must be re-drafted against the new source', 409);
    const clashes = coveringUnits(q, room.id, edition.pins, unit);
    insist(clashes.length === 0, 'coverage-overlap',
      'Another live translation already covers part of this source interval', 409);
    q.run('UPDATE translation_units SET published=?, active=1 WHERE room=? AND unit=?', revision, room.id, unit);
    // The projection changes for every source cue the unit covers, atomically.
    sequence = commit(q, room.id, edition.pins.map(pin => pin.cue), now);
  }
  append(q, room.id, now, actor, decision === 'publish' ? 'translation-publish' : 'translation-reject', unit,
    { revision, digest: fingerprint, sequence });
  return { unit, revision, decision, sequence,
    covers: edition.pins.map(pin => ({ cue: pin.cue, sourceRevision: pin.sourceRevision })) };
}

// Reviewer inspection of a translation revision and its exact coverage.
export function reviewTranslation(q, room, unitId, rawRevision) {
  const unit = slug(unitId, 'translation unit');
  const current = translationUnitState(q, room.id, unit);
  const revision = rawRevision === null ? current.latest
    : integer(rawRevision, 1, Number.MAX_SAFE_INTEGER, 'translation revision');
  const edition = verifyTranslationDigest(q, room.id, loadTranslationEdition(q, room.id, unit, revision));
  const decision = q.get('SELECT reviewer,disposition,decided FROM translation_reviews ' +
    'WHERE room=? AND unit=? AND revision=?', room.id, unit, revision) ?? null;
  const stale = stalePins(q, room.id, edition.pins).map(pin => pin.cue);
  return {
    unit, revision, digest: edition.digest, text: edition.words, latest: current.latest,
    published: current.published, active: current.active === 1, decision,
    covers: edition.pins.map(pin => ({ cue: pin.cue, sourceRevision: pin.sourceRevision,
      sourceDigest: pin.sourceDigest, current: pinIsCurrent(q, room.id, pin) })),
    staleCues: stale, canPublish: stale.length === 0,
  };
}

export function reviewSource(q, room, cueId, rawRevision) {
  const cue = slug(cueId, 'cue');
  const current = sourceCueState(q, room.id, cue);
  const revision = rawRevision === null ? current.latest
    : integer(rawRevision, 1, Number.MAX_SAFE_INTEGER, 'source revision');
  const edition = loadSourceEdition(q, room.id, cue, revision);
  const decision = q.get('SELECT reviewer,disposition,decided FROM source_reviews ' +
    'WHERE room=? AND cue=? AND revision=?', room.id, cue, revision) ?? null;
  return { cue, revision, digest: edition.digest, text: edition.words,
    startMs: edition.start_ms, endMs: edition.end_ms, latest: current.latest,
    published: current.published, decision };
}
