import { cmp, digest, hex, insist, integer, shape } from '../protocol/value.js';
import { loadSourceEdition, readSourceEdition } from './source.js';
import { loadTranslationEdition, verifyTranslationDigest } from './translation.js';

function bilingualHead(q, room) {
  const row = q.get('SELECT sequence FROM bilingual_sequence WHERE room=?', room);
  insist(row, 'room-integrity', 'Bilingual playback state is unavailable', 500);
  return row.sequence;
}

function cursorHash(binding, room, sequence) {
  return digest(['tour-captions.bilingual.v1', binding, room, sequence]);
}

function verifyCursor(raw, binding, room, head) {
  shape(raw, ['after', 'token'], 'bilingual playback cursor');
  if (raw.after === null) {
    insist(raw.token === null, 'bilingual-cursor', 'First connection requires an empty cursor');
    return null;
  }
  const seq = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'bilingual cursor');
  insist(seq <= head && hex(raw.token, 'bilingual token') === cursorHash(binding, room, seq),
    'bilingual-cursor', 'Cursor is not valid for this room and position', 409);
  return seq;
}

// Resolve the single live translation unit that covers a source cue. The same
// query builds every client view, so all players converge to identical pairs.
function coveringLiveUnit(q, room, cue) {
  const row = q.get(`SELECT p.unit,p.source_revision AS sourceRevision FROM translation_pins p
    JOIN translation_units u ON u.room=p.room AND u.unit=p.unit AND u.active=1 AND u.published=p.revision
    WHERE p.room=? AND p.cue=?`, room, cue);
  return row ?? null;
}

function buildEntry(q, room, sourceRow) {
  const source = readSourceEdition(sourceRow);
  const cover = coveringLiveUnit(q, room, source.cue);
  let translation = null;
  if (cover) {
    // The pair is emitted only when the approved unit's pin still names this
    // exact source revision. A stale or incomplete group yields no translation.
    if (cover.sourceRevision === source.revision) {
      const unit = verifyTranslationDigest(q, room, loadTranslationEdition(q, room, cover.unit,
        q.get('SELECT published FROM translation_units WHERE room=? AND unit=?', room, cover.unit).published));
      translation = { unit: cover.unit, revision: unit.revision, digest: unit.digest, text: unit.words,
        covers: unit.pins.map(pin => ({ cue: pin.cue, sourceRevision: pin.sourceRevision })) };
    }
  }
  return { source, translation };
}

// One immutable programme view: every current published source cue in time
// order, each paired with at most one matching translation. Missing translation
// is an explicit null, never a translation from another revision.
function snapshot(q, room) {
  const rows = q.all(`SELECT se.* FROM source_cues sc JOIN source_editions se
    ON se.room=sc.room AND se.cue=sc.cue AND se.revision=sc.published
    WHERE sc.room=? ORDER BY se.start_ms,se.cue`, room);
  let until = 0;
  return rows.map(row => {
    insist(row.start_ms >= until, 'bilingual-integrity', 'Published source cues are not ordered consistently', 500);
    until = row.end_ms;
    return buildEntry(q, room, row);
  });
}

function cuesChangedSince(q, room, after, head) {
  // Collapse to the last emission per cue within the window, mirroring the
  // monolingual delta semantics.
  const rows = q.all('SELECT cue, max(sequence) AS sequence FROM bilingual_output ' +
    'WHERE room=? AND sequence>? GROUP BY cue', room, after);
  const entries = rows.map(row => ({ cue: row.cue, sequence: row.sequence }))
    .sort((a, b) => a.sequence - b.sequence || cmp(a.cue, b.cue));
  // Every sequence in the window must have touched at least one cue.
  const touched = q.all('SELECT DISTINCT sequence FROM bilingual_output WHERE room=? AND sequence>? ORDER BY sequence',
    room, after);
  insist(touched.length === head - after && touched.every((item, index) => item.sequence === after + index + 1),
    'bilingual-integrity', 'Bilingual playback sequence is incomplete', 500);
  return entries;
}

function currentEntry(q, room, cue) {
  const state = q.get('SELECT published FROM source_cues WHERE room=? AND cue=?', room, cue);
  insist(state, 'bilingual-integrity', 'Playback references an unknown source cue', 500);
  if (state.published === null) return null;
  return buildEntry(q, room, loadSourceEdition(q, room, cue, state.published));
}

function currentDelta(q, room, after, head) {
  const changes = cuesChangedSince(q, room, after, head);
  return changes.map(item => {
    const entry = currentEntry(q, room, item.cue);
    return { cue: item.cue, sequence: item.sequence, entry };
  }).sort((a, b) => a.sequence - b.sequence || cmp(a.cue, b.cue));
}

export function bilingualPlayback(q, room, binding, raw) {
  const head = bilingualHead(q, room.id);
  const after = verifyCursor(raw, binding, room.id, head);
  const cursor = { after: head, token: cursorHash(binding, room.id, head) };
  if (after === null || head - after > room.retention) {
    return { room: room.id, mode: 'replace', reason: after === null ? 'initial' : 'behind-window',
      cursor, entries: snapshot(q, room.id) };
  }
  return { room: room.id, mode: 'apply', cursor, changes: currentDelta(q, room.id, after, head) };
}

// Which source cues currently lack a matching translation, for readiness views.
export function translationGaps(q, room) {
  const rows = q.all('SELECT cue,published FROM source_cues WHERE room=? AND published IS NOT NULL ORDER BY cue', room);
  const gaps = [];
  for (const row of rows) {
    const cover = coveringLiveUnit(q, room, row.cue);
    if (!cover || cover.sourceRevision !== row.published) gaps.push(row.cue);
  }
  return gaps;
}
