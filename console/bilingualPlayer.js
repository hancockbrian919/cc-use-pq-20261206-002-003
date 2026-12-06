import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { cmp, different, digest, hex, insist, integer, list, shape, slug, stable } from '../protocol/value.js';
import { localDocument } from './files.js';
import { submit } from './client.js';

const CURSOR_DOMAIN = 'tour-captions.bilingual.v1';

function cursor(raw, directory, room) {
  shape(raw, ['after', 'token'], 'returned bilingual cursor');
  const after = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'bilingual cursor sequence');
  const token = hex(raw.token, 'bilingual cursor token');
  insist(token === digest([CURSOR_DOMAIN, directory, room, after]),
    'bilingual-player-cursor', 'Returned cursor does not bind this room and position');
  return { after, token };
}

function translation(raw) {
  if (raw === null) return null;
  shape(raw, ['unit', 'revision', 'digest', 'text', 'covers'], 'public translation');
  const unit = slug(raw.unit, 'translation unit');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'translation revision');
  const digestValue = hex(raw.digest, 'translation digest');
  insist(typeof raw.text === 'string' && raw.text.length > 0 && Buffer.byteLength(raw.text) <= 1200 &&
    !/[\p{Cc}\p{Cf}<>]/u.test(raw.text), 'bilingual-player-text', 'Unexpected translation text in playback response');
  const covers = different(list(raw.covers, 1, 32, 'translation coverage').map(item => {
    shape(item, ['cue', 'sourceRevision'], 'coverage entry');
    return { cue: slug(item.cue, 'covered cue'),
      sourceRevision: integer(item.sourceRevision, 1, Number.MAX_SAFE_INTEGER, 'covered source revision') };
  }), item => item.cue, 'translation coverage cues');
  return { unit, revision, digest: digestValue, text: raw.text, covers };
}

function entry(raw, room) {
  shape(raw, ['source', 'translation'], 'bilingual entry');
  shape(raw.source, ['cue', 'revision', 'digest', 'startMs', 'endMs', 'text'], 'public source');
  const cue = slug(raw.source.cue, 'source cue');
  const revision = integer(raw.source.revision, 1, Number.MAX_SAFE_INTEGER, 'source revision');
  const digestValue = hex(raw.source.digest, 'source digest');
  const startMs = integer(raw.source.startMs, 0, room.durationMs - 1, 'source start');
  const endMs = integer(raw.source.endMs, startMs + 1, room.durationMs, 'source end');
  insist(typeof raw.source.text === 'string' && raw.source.text.length > 0 &&
    Buffer.byteLength(raw.source.text) <= 1200 &&
    !/[\p{Cc}\p{Cf}<>]/u.test(raw.source.text), 'bilingual-player-text', 'Unexpected source text in playback response');
  const paired = translation(raw.translation);
  // The hard pairing rule: an attached translation must actually cover this cue
  // at this exact source revision. The player refuses any uncorresponded pair.
  if (paired) insist(paired.covers.some(c => c.cue === cue && c.sourceRevision === revision),
    'bilingual-pair', 'Translation does not correspond to the source revision shown');
  return { source: { cue, revision, digest: digestValue, startMs, endMs, text: raw.source.text },
    translation: paired };
}

function ordered(items) {
  const sorted = different(items, item => item.source.cue, 'bilingual source cues')
    .sort((a, b) => a.source.startMs - b.source.startMs || cmp(a.source.cue, b.source.cue));
  let end = 0;
  for (const item of sorted) {
    insist(item.source.startMs >= end, 'bilingual-interval', 'Current bilingual sources overlap');
    end = item.source.endMs;
  }
  return sorted;
}

function apply(previous, raw, room, directory) {
  insist(raw?.room === room.id, 'bilingual-player-room', 'Gateway returned a different room');
  if (raw.mode === 'replace') {
    shape(raw, ['room', 'mode', 'reason', 'cursor', 'entries'], 'bilingual replacement');
    insist(raw.reason === (previous ? 'behind-window' : 'initial'), 'bilingual-player-mode', 'Unexpected replacement');
    const head = cursor(raw.cursor, directory, room.id);
    insist(!previous || head.after > previous.cursor.after, 'bilingual-regression', 'Replacement is older than local state');
    return { directory, room: room.id, cursor: head,
      entries: ordered(list(raw.entries, 0, 512, 'bilingual entries').map(item => entry(item, room))) };
  }
  insist(previous && raw.mode === 'apply', 'bilingual-player-mode', 'Bilingual changes require a local snapshot');
  shape(raw, ['room', 'mode', 'cursor', 'changes'], 'bilingual update');
  const head = cursor(raw.cursor, directory, room.id);
  insist(head.after >= previous.cursor.after, 'bilingual-regression', 'Gateway position moved backwards');
  const byCue = new Map(previous.entries.map(item => [item.source.cue, item]));
  const updates = different(list(raw.changes, 0, 128, 'bilingual changes'), item => item?.cue, 'changed cues')
    .sort((a, b) => a.sequence - b.sequence || cmp(a.cue, b.cue));
  let lastSequence = previous.cursor.after;
  for (const item of updates) {
    shape(item, ['cue', 'sequence', 'entry'], 'bilingual change');
    const cue = slug(item.cue, 'changed cue');
    // One committed sequence may touch several cues atomically, so equal
    // sequence values are valid; values must still advance without gaps.
    const sequence = integer(item.sequence, lastSequence, head.after, 'changed sequence');
    if (sequence > lastSequence) lastSequence = sequence;
    if (item.entry === null) byCue.delete(cue);
    else {
      const built = entry(item.entry, room);
      insist(built.source.cue === cue, 'bilingual-player-cue', 'Change points to another source cue');
      byCue.set(cue, built);
    }
  }
  insist(lastSequence === head.after, 'bilingual-incomplete', 'Gateway omitted changes through the supplied position');
  return { directory, room: room.id, cursor: head, entries: ordered([...byCue.values()]) };
}

function previousSnapshot(file, room, directory) {
  let raw;
  try {
    raw = localDocument(file, { private: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  shape(raw, ['directory', 'room', 'cursor', 'entries'], 'bilingual player state');
  insist(raw.directory === directory && raw.room === room.id,
    'bilingual-player-binding', 'State belongs to a different directory or room');
  return { directory, room: raw.room, cursor: cursor(raw.cursor, directory, room.id),
    entries: ordered(list(raw.entries, 0, 512, 'saved bilingual entries').map(item => entry(item, room))) };
}

function save(file, state) {
  const parent = dirname(file);
  const partial = join(parent, '.' + basename(file) + '.' + randomBytes(8).toString('hex'));
  const fd = openSync(partial, 'wx', 0o600);
  let committed = false;
  try {
    try {
      writeFileSync(fd, stable(state) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(partial, file);
    committed = true;
    const folder = openSync(parent, 'r');
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  } finally {
    if (!committed) unlinkSync(partial);
  }
}

export async function syncBilingualPlayer(file, url, signer, room, operation) {
  insist(statSync(dirname(file)).isDirectory(), 'bilingual-player-file', 'Player state needs an existing directory');
  const lock = file + '.lock';
  closeSync(openSync(lock, 'wx', 0o600));
  try {
    const former = previousSnapshot(file, room, signer.directory);
    const current = await submit(url, signer, room.id, 'bilingual-playback', operation,
      former?.cursor ?? { after: null, token: null });
    const state = apply(former, current.result, room, signer.directory);
    save(file, state);
    return { room: room.id, cursor: state.cursor, mode: current.result.mode,
      reason: current.result.reason ?? null, entries: state.entries };
  } finally {
    unlinkSync(lock);
  }
}

// Resolve the single bilingual entry on screen at a programme position.
export function bilingualFrame(playback, room, position) {
  integer(position, 0, room.durationMs, 'programme position');
  insist(playback.room === room.id, 'bilingual-frame-room', 'Playback data must belong to the selected room');
  let left = 0;
  let right = playback.entries.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (playback.entries[middle].source.endMs <= position) left = middle + 1;
    else right = middle;
  }
  const upcoming = playback.entries[left];
  const line = upcoming && upcoming.source.startMs <= position ? upcoming : null;
  return {
    room: room.id, at: position, position: playback.cursor.after,
    entry: line,
    nextChangeAt: line ? line.source.endMs : upcoming?.source.startMs ?? null,
  };
}
