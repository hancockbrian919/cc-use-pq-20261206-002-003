import { cmp, digest, different, hex, insist, integer, list, shape, slug, when } from '../protocol/value.js';
import { loadSourceEdition, sourceCueState } from './source.js';

const MAX_TEXT = 1200;
const MAX_PINS = 32;
const MAX_UNITS = 512;

function translationWords(value) {
  insist(typeof value === 'string' && value.length > 0 && value === value.trim() &&
    Buffer.byteLength(value) <= MAX_TEXT && !/[\p{Cc}\p{Cf}<>]/u.test(value) &&
    !/[\uD800-\uDFFF]/u.test(value), 'translation-text', 'Expected bounded plain translation text');
  return value;
}

// A unit declares the exact source interval it covers. Every pin names the cue,
// the source revision it was translated from and that revision's digest, so a
// translation cannot silently follow a source it was never reviewed against.
function pinInput(raw, room) {
  shape(raw, ['cue', 'sourceRevision', 'sourceDigest'], 'translation coverage pin');
  const cue = slug(raw.cue, 'covered cue');
  const sourceRevision = integer(raw.sourceRevision, 1, Number.MAX_SAFE_INTEGER, 'covered source revision');
  const sourceDigest = hex(raw.sourceDigest, 'covered source digest');
  const edition = loadSourceEdition(room.query, room.id, cue, sourceRevision);
  insist(edition.digest === sourceDigest, 'pin-binding',
    'Coverage pin does not match the named source revision', 409);
  const state = sourceCueState(room.query, room.id, cue);
  insist(state.latest === sourceRevision, 'pin-stale',
    'Coverage pin must name the current source revision', 409);
  return { cue, sourceRevision, sourceDigest, start_ms: edition.start_ms, end_ms: edition.end_ms };
}

export function translationDraftInput(raw, room) {
  shape(raw, ['unit', 'base', 'text', 'covers'], 'translation draft');
  const unit = slug(raw.unit, 'translation unit');
  const base = integer(raw.base, 0, Number.MAX_SAFE_INTEGER - 1, 'previous translation revision');
  const text = translationWords(raw.text);
  const pins = different(list(raw.covers, 1, MAX_PINS, 'coverage pins')
    .map(item => pinInput(item, room)), pin => pin.cue, 'covered cues')
    .sort((a, b) => cmp(a.cue, b.cue));
  return { unit, base, text, pins: pins.map((pin, ordinal) => ({ ...pin, ordinal })) };
}

export function translationDigest(room, unit, edition, pins) {
  const coverage = pins.map(pin => [pin.cue, pin.sourceRevision, pin.sourceDigest]);
  return digest(['tour-captions.translation.v1', room, unit, edition.revision,
    edition.words, coverage, edition.author, edition.owner, edition.created]);
}

export function createTranslationEdition(q, room, actor, owner, raw, now) {
  const context = { query: q, id: room.id };
  const entry = translationDraftInput(raw, context);
  const existing = q.get('SELECT * FROM translation_units WHERE room=? AND unit=?', room.id, entry.unit);
  insist((existing?.latest ?? 0) === entry.base, 'translation-revision-conflict',
    'Translation draft is not based on the current version', 409);
  if (existing) {
    q.run('UPDATE translation_units SET latest=? WHERE room=? AND unit=?', entry.base + 1, room.id, entry.unit);
  } else {
    const count = q.get('SELECT count(*) AS count FROM translation_units WHERE room=?', room.id).count;
    insist(count < MAX_UNITS, 'translation-limit', 'Room has reached its translation unit limit', 409);
    q.run('INSERT INTO translation_units VALUES (?,?,1,NULL,1)', room.id, entry.unit);
  }
  const revision = entry.base + 1;
  const edition = {
    room: room.id, unit: entry.unit, revision, words: entry.text,
    author: actor, owner, created: when(now, 'translation draft time'),
  };
  const fingerprint = translationDigest(room.id, entry.unit, edition, entry.pins);
  q.run('INSERT INTO translation_editions VALUES (?,?,?,?,?,?,?,?)', room.id, entry.unit, revision,
    entry.text, fingerprint, actor, owner, edition.created);
  for (const pin of entry.pins) {
    q.run('INSERT INTO translation_pins VALUES (?,?,?,?,?,?,?)', room.id, entry.unit, revision,
      pin.cue, pin.sourceRevision, pin.sourceDigest, pin.ordinal);
  }
  return { unit: entry.unit, revision, digest: fingerprint,
    covers: entry.pins.map(pin => ({ cue: pin.cue, sourceRevision: pin.sourceRevision, sourceDigest: pin.sourceDigest })) };
}

export function loadTranslationEdition(q, room, unit, version) {
  const item = q.get('SELECT * FROM translation_editions WHERE room=? AND unit=? AND revision=?', room, unit, version);
  insist(item, 'translation-missing', 'Translation revision is missing', 404);
  return item;
}

export function loadPins(q, room, unit, version) {
  return q.all('SELECT cue,source_revision AS sourceRevision,source_digest AS sourceDigest,ordinal ' +
    'FROM translation_pins WHERE room=? AND unit=? AND revision=? ORDER BY ordinal', room, unit, version);
}

export function verifyTranslationDigest(q, room, item) {
  const pins = loadPins(q, room, item.unit, item.revision);
  const edition = { words: item.words, author: item.author, owner: item.owner, created: item.created, revision: item.revision };
  const expected = translationDigest(room, item.unit, edition, pins.map(pin =>
    ({ cue: pin.cue, sourceRevision: pin.sourceRevision, sourceDigest: pin.sourceDigest })));
  insist(expected === item.digest, 'translation-integrity', 'Translation revision differs from its digest', 500);
  return { ...item, pins };
}

export function readTranslationEdition(item) {
  return { unit: item.unit, revision: item.revision, digest: item.digest, text: item.words,
    covers: item.pins.map(pin => ({ cue: pin.cue, sourceRevision: pin.sourceRevision, sourceDigest: pin.sourceDigest })) };
}

export function translationUnitState(q, room, unit) {
  const state = q.get('SELECT * FROM translation_units WHERE room=? AND unit=?', room, unit);
  insist(state, 'translation-missing', 'Translation unit is missing', 404);
  return state;
}

// A pin is live only while the exact source revision it names is still the
// current, published source for that cue. A newer approved source supersedes it.
export function pinIsCurrent(q, room, pin) {
  const state = sourceCueState(q, room, pin.cue);
  return state.published === pin.sourceRevision && state.latest === pin.sourceRevision;
}

export function stalePins(q, room, pins) {
  return pins.filter(pin => !pinIsCurrent(q, room, pin));
}

// Two live translation units may not cover the same source cue at once, otherwise
// a player would have to choose between two translations for one source line.
export function coveringUnits(q, room, pins, excludeUnit = null) {
  const cues = pins.map(pin => pin.cue);
  if (!cues.length) return [];
  const placeholders = cues.map(() => '?').join(',');
  const rows = q.all(`SELECT DISTINCT p.unit FROM translation_pins p JOIN translation_units u
    ON u.room=p.room AND u.unit=p.unit AND u.active=1
    WHERE p.room=? AND p.unit<>? AND p.cue IN (${placeholders})`, room, excludeUnit ?? '', ...cues);
  return rows.map(row => row.unit);
}
