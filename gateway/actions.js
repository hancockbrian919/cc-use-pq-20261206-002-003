import { auditPage, append } from '../journal/audit.js';
import { lookupReceipt } from '../journal/receipts.js';
import { reconcile } from '../journal/reconcile.js';
import { blockPrincipal } from '../programme/access.js';
import { createEdition, readEdition } from '../programme/edition.js';
import { playback } from '../programme/playback.js';
import { decide, reviewView, withdraw } from '../programme/publication.js';
import { deliveryStatus } from '../programme/monitor.js';
import { readiness, rundown } from '../programme/rundown.js';
import { createSourceEdition } from '../bilingual/source.js';
import { createTranslationEdition } from '../bilingual/translation.js';
import { decideSource, decideTranslation, reviewSource, reviewTranslation } from '../bilingual/approval.js';
import { bilingualPlayback, translationGaps } from '../bilingual/playback.js';
import { reconcileBilingual } from '../bilingual/reconcile.js';
import { insist, shape } from '../protocol/value.js';

function draft(q, trust, request, now) {
  const { room, document, identity } = request;
  const result = createEdition(q, room, document.principal, identity.record.name, document.payload, now);
  append(q, room.id, now, document.principal, 'draft', result.cue, { revision: result.revision, digest: result.digest });
  return result;
}

function describe(q, trust, request) {
  const { room, document } = request;
  shape(document.payload, ['cue', 'revision'], 'caption inspection');
  const { edition, latest, published, decision } = reviewView(q, room.id, document.payload.cue, document.payload.revision);
  return { ...readEdition(edition), author: edition.author, created: edition.created, latest, published, decision };
}

function audit(q, trust, request) {
  const { room, document } = request;
  const raw = shape(document.payload, ['after', 'limit'], 'audit view');
  return auditPage(q, room.id, raw.after, raw.limit);
}

function verifyRoom(q, trust, request) {
  const { room, document } = request;
  const raw = shape(document.payload, ['head'], 'audit verification');
  const ledger = reconcile(q, trust, room.id, raw.head);
  const bilingual = reconcileBilingual(q, trust, room.id, raw.head);
  return { ...ledger, bilingual };
}

// ---- Bilingual, source-dependency aware editing ----

function sourceDraft(q, trust, request, now) {
  const { room, document, identity } = request;
  const result = createSourceEdition(q, room, document.principal, identity.record.name, document.payload, now);
  append(q, room.id, now, document.principal, 'source-draft', result.cue,
    { revision: result.revision, digest: result.digest });
  return result;
}

function translationDraft(q, trust, request, now) {
  const { room, document, identity } = request;
  const result = createTranslationEdition(q, room, document.principal, identity.record.name, document.payload, now);
  append(q, room.id, now, document.principal, 'translation-draft', result.unit,
    { revision: result.revision, digest: result.digest, covers: result.covers });
  return result;
}

function sourceReview(q, trust, request) {
  const { room, document } = request;
  shape(document.payload, ['cue', 'revision'], 'source inspection');
  return reviewSource(q, room, document.payload.cue, document.payload.revision);
}

function translationReview(q, trust, request) {
  const { room, document } = request;
  shape(document.payload, ['unit', 'revision'], 'translation inspection');
  return reviewTranslation(q, room, document.payload.unit, document.payload.revision);
}

function bilingualGaps(q, trust, request) {
  const { room } = request;
  return { room: room.id, missingTranslation: translationGaps(q, room.id) };
}

const routes = {
  draft: { role: 'writer', write: true, run: draft },
  inspect: { role: 'reviewer', run: describe },
  readiness: { role: 'reviewer', run: (q, trust, { room, document }) => readiness(q, room, document.payload) },
  rundown: { role: 'reviewer', run: (q, trust, { room, document }) => rundown(q, room, document.payload) },
  decide: { role: 'reviewer', write: true, run: (q, trust, { room, document, identity }, now) =>
    decide(q, room, document.principal, identity.record.name, document.payload, now) },
  withdraw: { role: 'operator', write: true, run: (q, trust, { room, document }, now) =>
    withdraw(q, room, document.principal, document.payload, now) },
  block: { role: 'operator', write: true, run: (q, trust, { room, document }, now) =>
    blockPrincipal(q, trust, room.id, document.principal, document.payload, now) },
  playback: { role: 'player', run: (q, trust, { room, document }) => playback(q, room, trust.digest, document.payload) },
  'source-draft': { role: 'writer', write: true, run: sourceDraft },
  'translation-draft': { role: 'writer', write: true, run: translationDraft },
  'source-inspect': { role: 'reviewer', run: sourceReview },
  'translation-inspect': { role: 'reviewer', run: translationReview },
  'source-decide': { role: 'reviewer', write: true, run: (q, trust, { room, document, identity }, now) =>
    decideSource(q, room, document.principal, identity.record.name, document.payload, now) },
  'translation-decide': { role: 'reviewer', write: true, run: (q, trust, { room, document, identity }, now) =>
    decideTranslation(q, room, document.principal, identity.record.name, document.payload, now) },
  'bilingual-gaps': { role: 'reviewer', run: bilingualGaps },
  'bilingual-playback': { role: 'player',
    run: (q, trust, { room, document }) => bilingualPlayback(q, room, trust.digest, document.payload) },
  receipt: { run: (q, trust, proof, now) => lookupReceipt(q, proof, now, name => action(name).role) },
  audit: { role: 'operator', run: audit },
  delivery: { role: 'operator', run: (q, trust, { room, document }) => deliveryStatus(q, room, document.payload) },
  verify: { role: 'operator', run: verifyRoom },
};

export function action(name) {
  insist(Object.hasOwn(routes, name), 'action', 'Unknown protocol action', 404);
  return routes[name];
}
