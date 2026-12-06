import { digest, insist, integer, shape, slug, when } from '../protocol/value.js';

const MAX_TEXT = 1200;
const MAX_EDITION_MS = 45_000;
const MAX_CUES = 512;

// Source lines are plain text, with the same bounded, injection-free rules as
// on-screen captions.
export function sourceWords(value) {
  insist(typeof value === 'string' && value.length > 0 && value === value.trim() &&
    Buffer.byteLength(value) <= MAX_TEXT && !/[\p{Cc}\p{Cf}<>]/u.test(value) &&
    !/[\uD800-\uDFFF]/u.test(value), 'source-text', 'Expected bounded plain source text');
  return value;
}

function position(raw, maximum) {
  const start = integer(raw.startMs, 0, maximum, 'source start');
  const end = integer(raw.endMs, 0, maximum, 'source end');
  insist(end > start && end - start <= MAX_EDITION_MS, 'source-interval', 'Source span is invalid');
  return { start, end };
}

export function sourceDraftInput(raw, room) {
  shape(raw, ['cue', 'base', 'startMs', 'endMs', 'text'], 'source draft');
  return {
    cue: slug(raw.cue, 'cue'),
    base: integer(raw.base, 0, Number.MAX_SAFE_INTEGER - 1, 'previous source revision'),
    ...position(raw, room.durationMs), text: sourceWords(raw.text),
  };
}

export function sourceDigest(room, cue, edition) {
  return digest(['tour-captions.source.v1', room, cue, edition.revision, edition.start_ms,
    edition.end_ms, edition.words, edition.author, edition.owner, edition.created]);
}

function seal(room, actor, owner, entry, at) {
  return {
    room: room.id, cue: entry.cue, revision: entry.base + 1,
    start_ms: entry.start, end_ms: entry.end, words: entry.text,
    author: actor, owner, created: when(at, 'source draft time'),
  };
}

export function createSourceEdition(q, room, actor, owner, raw, now) {
  const entry = sourceDraftInput(raw, room);
  const existing = q.get('SELECT * FROM source_cues WHERE room=? AND cue=?', room.id, entry.cue);
  insist((existing?.latest ?? 0) === entry.base, 'source-revision-conflict',
    'Source draft is not based on the current version', 409);
  if (existing) {
    q.run('UPDATE source_cues SET latest=? WHERE room=? AND cue=?', entry.base + 1, room.id, entry.cue);
  } else {
    const count = q.get('SELECT count(*) AS count FROM source_cues WHERE room=?', room.id).count;
    insist(count < MAX_CUES, 'source-limit', 'Room has reached its source cue limit', 409);
    q.run('INSERT INTO source_cues VALUES (?,?,1,NULL)', room.id, entry.cue);
  }
  const row = seal(room, actor, owner, entry, now);
  const fingerprint = sourceDigest(room.id, entry.cue, row);
  q.run('INSERT INTO source_editions VALUES (?,?,?,?,?,?,?,?,?,?)', room.id, entry.cue, row.revision,
    row.start_ms, row.end_ms, row.words, fingerprint, row.author, row.owner, row.created);
  return { cue: entry.cue, revision: row.revision, digest: fingerprint };
}

export function loadSourceEdition(q, room, cue, version) {
  const item = q.get('SELECT * FROM source_editions WHERE room=? AND cue=? AND revision=?', room, cue, version);
  insist(item, 'source-missing', 'Source revision is missing', 404);
  insist(sourceDigest(room, cue, item) === item.digest, 'source-integrity',
    'Source revision differs from its digest', 500);
  return item;
}

export function readSourceEdition(row) {
  return { cue: row.cue, revision: row.revision, digest: row.digest,
    startMs: row.start_ms, endMs: row.end_ms, text: row.words };
}

export function sourceCueState(q, room, cue) {
  const state = q.get('SELECT * FROM source_cues WHERE room=? AND cue=?', room, cue);
  insist(state, 'source-missing', 'Source cue is missing', 404);
  return state;
}
