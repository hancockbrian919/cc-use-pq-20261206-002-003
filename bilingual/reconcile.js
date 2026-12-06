import { insist, stable } from '../protocol/value.js';
import { loadSourceEdition } from './source.js';
import { loadPins, loadTranslationEdition, verifyTranslationDigest } from './translation.js';
import { verifyAudit } from '../journal/audit.js';

function agreement(value, message) {
  insist(value, 'bilingual-ledger-projection', message, 500);
}

function historicalGrant(trust, room, name, role, at, blocked) {
  const principal = trust.principals.get(name)?.record;
  return !blocked.has(name) && principal?.grants.some(item => item.room === room &&
    item.role === role && item.from <= at && at < item.until);
}

const EVENT_ROLES = Object.freeze({
  'source-draft': 'writer', 'translation-draft': 'writer',
  'source-publish': 'reviewer', 'source-reject': 'reviewer',
  'translation-publish': 'reviewer', 'translation-reject': 'reviewer',
});

function confirmSourceDraft(q, trust, room, entry, current) {
  const revision = entry.details.revision;
  const edition = loadSourceEdition(q, room, entry.reference, revision);
  const actor = trust.principals.get(entry.actor)?.record;
  agreement(trust.principals.has(edition.author) && edition.author === entry.actor &&
    edition.owner === actor?.name && revision === (current?.latest ?? 0) + 1 &&
    edition.created === entry.occurred && edition.digest === entry.details.digest,
  'Source draft event does not match successive stored revisions');
  return { latest: revision, published: current?.published ?? null };
}

function confirmTranslationDraft(q, trust, room, entry, current) {
  const revision = entry.details.revision;
  const edition = verifyTranslationDigest(q, room, loadTranslationEdition(q, room, entry.reference, revision));
  const actor = trust.principals.get(entry.actor)?.record;
  const pins = loadPins(q, room, entry.reference, revision);
  agreement(trust.principals.has(edition.author) && edition.author === entry.actor &&
    edition.owner === actor?.name && revision === (current?.latest ?? 0) + 1 &&
    edition.created === entry.occurred && edition.digest === entry.details.digest &&
    stable(pins.map(p => [p.cue, p.sourceRevision, p.sourceDigest])) ===
      stable(entry.details.covers.map(c => [c.cue, c.sourceRevision, c.sourceDigest])),
  'Translation draft event does not match stored revision and coverage');
  return { latest: revision, published: current?.published ?? null, active: current?.active ?? 1 };
}

function confirmSourceDecision(q, room, entry, current) {
  const record = q.get('SELECT * FROM source_reviews WHERE room=? AND cue=? AND revision=?',
    room, entry.reference, entry.details.revision);
  agreement(record?.reviewer === entry.actor && record.digest === entry.details.digest &&
    record.disposition === (entry.event === 'source-publish' ? 'publish' : 'reject') &&
    record.decided === entry.occurred && current?.latest === entry.details.revision,
  'Source review does not match the latest draft and recorded reviewer');
}

function confirmTranslationDecision(q, room, entry, current) {
  const record = q.get('SELECT * FROM translation_reviews WHERE room=? AND unit=? AND revision=?',
    room, entry.reference, entry.details.revision);
  agreement(record?.reviewer === entry.actor && record.digest === entry.details.digest &&
    record.disposition === (entry.event === 'translation-publish' ? 'publish' : 'reject') &&
    record.decided === entry.occurred && current?.latest === entry.details.revision,
  'Translation review does not match the latest draft and recorded reviewer');
}

// Replay the bilingual projection from the audit chain and confirm the stored
// publication, active flags and output sequence match every recorded decision.
export function reconcileBilingual(q, trust, room, anchor) {
  const sources = new Map();
  const units = new Map();
  const blocked = new Set();
  // Access blocks live in the shared ledger; collect them for grant checks.
  const totals = { sourceEditions: 0, sourceReviews: 0, translationEditions: 0,
    translationReviews: 0, invalidations: 0, sequence: 0 };
  const verified = verifyAudit(q, room, anchor, entry => {
    if (entry.event === 'access-blocked') {
      blocked.add(entry.reference);
      return;
    }
    const role = EVENT_ROLES[entry.event];
    if (role) historicalGrant(trust, room, entry.actor, role, entry.occurred, blocked);
    let current;
    switch (entry.event) {
      case 'source-draft':
        sources.set(entry.reference, confirmSourceDraft(q, trust, room, entry, sources.get(entry.reference)));
        totals.sourceEditions++;
        break;
      case 'translation-draft':
        units.set(entry.reference, confirmTranslationDraft(q, trust, room, entry, units.get(entry.reference)));
        totals.translationEditions++;
        break;
      case 'source-publish':
      case 'source-reject':
        current = sources.get(entry.reference);
        confirmSourceDecision(q, room, entry, current);
        totals.sourceReviews++;
        if (entry.event === 'source-publish') {
          current.published = entry.details.revision;
          // The publish record names every unit its source change invalidated;
          // each named unit must exist and is projected inactive.
          const invalidations = entry.details.invalidatedUnits ?? [];
          for (const unit of invalidations) {
            agreement(units.has(unit), 'Invalidation references an unknown translation unit');
            units.get(unit).active = 0;
            totals.invalidations++;
          }
          totals.sequence++;
          agreement(entry.details.sequence === totals.sequence,
            'Source publication did not advance the bilingual sequence once');
        }
        break;
      case 'translation-invalidated': {
        // A system invalidation only corroborates a publish's named list.
        const target = units.get(entry.reference);
        agreement(target, 'Invalidation event references an unknown translation unit');
        agreement(Array.isArray(entry.details.stale) && entry.details.stale.length > 0,
          'Invalidation event names no stale coverage');
        break;
      }
      case 'translation-publish':
      case 'translation-reject':
        current = units.get(entry.reference);
        confirmTranslationDecision(q, room, entry, current);
        totals.translationReviews++;
        if (entry.event === 'translation-publish') {
          current.published = entry.details.revision;
          current.active = 1;
          totals.sequence++;
          agreement(entry.details.sequence === totals.sequence,
            'Translation publication did not advance the bilingual sequence once');
        }
        break;
      default:
        // Monolingual and operational events are reconciled by the other verifier.
        break;
    }
  });

  // Confirm stored source state matches the replayed projection.
  const sourceRows = q.all('SELECT cue,latest,published FROM source_cues WHERE room=?', room);
  agreement(sourceRows.length === sources.size && sourceRows.every(row => {
    const known = sources.get(row.cue);
    return known?.latest === row.latest && known.published === row.published;
  }), 'Current source state does not match recorded decisions');

  // Confirm stored translation state, including the active/inactive flag.
  const unitRows = q.all('SELECT unit,latest,published,active FROM translation_units WHERE room=?', room);
  agreement(unitRows.length === units.size && unitRows.every(row => {
    const known = units.get(row.unit);
    return known?.latest === row.latest && known.published === row.published &&
      known.active === row.active;
  }), 'Current translation state does not match recorded decisions');

  const counts = {
    sourceEditions: q.get('SELECT count(*) AS n FROM source_editions WHERE room=?', room).n,
    sourceReviews: q.get('SELECT count(*) AS n FROM source_reviews WHERE room=?', room).n,
    translationEditions: q.get('SELECT count(*) AS n FROM translation_editions WHERE room=?', room).n,
    translationReviews: q.get('SELECT count(*) AS n FROM translation_reviews WHERE room=?', room).n,
    sequence: q.get('SELECT sequence FROM bilingual_sequence WHERE room=?', room).sequence,
    outputRows: q.get('SELECT count(*) AS n FROM bilingual_output WHERE room=?', room).n,
  };
  agreement(stable({
    sourceEditions: totals.sourceEditions, sourceReviews: totals.sourceReviews,
    translationEditions: totals.translationEditions, translationReviews: totals.translationReviews,
    sequence: totals.sequence,
  }) === stable({
    sourceEditions: counts.sourceEditions, sourceReviews: counts.sourceReviews,
    translationEditions: counts.translationEditions, translationReviews: counts.translationReviews,
    sequence: counts.sequence,
  }), 'Store contains bilingual data without verified ledger events');
  // Each committed sequence must have emitted at least one output row.
  agreement(counts.outputRows >= counts.sequence && counts.sequence === totals.sequence,
    'Bilingual output does not cover every committed sequence');
  return { room, head: verified.head, events: verified.events, ...totals,
    sources: sources.size, units: units.size };
}
