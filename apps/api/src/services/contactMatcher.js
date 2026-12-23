'use strict';

const normalize = (name) => String(name || '').normalize('NFKD')
  .replace(/\p{M}/gu, '').trim().toLowerCase().replace(/\s+/g, ' ');

// Jaro-Winkler similarity favors common prefixes while tolerating transpositions.
const similarity = (left, right) => {
  const a = Array.from(normalize(left));
  const b = Array.from(normalize(right));
  if (!a.length || !b.length) return 0;
  const radius = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const used = new Set();
  const matched = [];
  for (const [i, char] of a.entries()) {
    for (let j = Math.max(0, i - radius); j <= Math.min(b.length - 1, i + radius); j++) {
      if (char !== b[j] || used.has(j)) continue;
      matched.push(char);
      used.add(j);
      break;
    }
  }
  if (!matched.length) return 0;
  const ordered = b.filter((_, i) => used.has(i));
  const transpositions = matched.filter((char, i) => char !== ordered[i]).length / 2;
  const jaro = (matched.length / a.length + matched.length / b.length
    + (matched.length - transpositions) / matched.length) / 3;
  let prefix = 0;
  while (prefix < 4 && prefix < a.length && a[prefix] === b[prefix]) prefix++;
  return jaro > 0.7 ? jaro + prefix * 0.1 * (1 - jaro) : jaro;
};

const extractNicknames = (contact) => {
  const list = [];
  if (typeof contact.nickname === 'string' && contact.nickname.trim()) {
    list.push(contact.nickname.trim());
  }
  if (Array.isArray(contact.nicknames)) {
    for (const n of contact.nicknames) {
      if (typeof n === 'string' && n.trim()) list.push(n.trim());
    }
  }
  return list;
};

const scoreContact = (query, contact) => {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return { score: 0, exactMatch: false, matchedOn: null };

  const normalizedLabel = normalize(contact.label);
  if (normalizedLabel === normalizedQuery) {
    return { score: 1, exactMatch: true, matchedOn: 'label' };
  }

  const nicknames = extractNicknames(contact);
  for (const nick of nicknames) {
    if (normalize(nick) === normalizedQuery) {
      return { score: 1, exactMatch: true, matchedOn: 'nickname' };
    }
  }

  let bestScore = similarity(normalizedQuery, normalizedLabel);
  let matchedOn = 'label';

  // Token-level matching so "Emeka" matches "Emeka Okafor" or "Emeka (Work)" cleanly
  const labelTokens = normalizedLabel.split(' ').filter(Boolean);
  for (const token of labelTokens) {
    if (token === normalizedQuery) {
      if (0.96 > bestScore) {
        bestScore = 0.96;
        matchedOn = 'token';
      }
    } else {
      const tokenSim = similarity(normalizedQuery, token);
      if (tokenSim > bestScore) {
        bestScore = tokenSim;
        matchedOn = 'token';
      }
    }
  }

  for (const nick of nicknames) {
    const nickSim = similarity(normalizedQuery, nick);
    if (nickSim > bestScore) {
      bestScore = nickSim;
      matchedOn = 'nickname';
    }
  }

  return { score: bestScore, exactMatch: false, matchedOn };
};

const toEpochMs = (value) => {
  if (!value) return 0;
  const ts = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ts) ? ts : 0;
};

const toFrequency = (contact) => {
  const raw = contact.recentTransferCount ?? contact.transferCount ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

/**
 * Ranks candidate contacts matching `name` (by label, token, or nickname) in order:
 *   1. Exact match (label or nickname)
 *   2. Fuzzy score tier (when scores are not closely tied within `tieThreshold`)
 *   3. Recent transfer frequency (descending), then recency (`lastTransferAt` descending)
 *   4. Alphabetical by `label`
 *
 * @param {string} name
 * @param {Array<object>} contacts
 * @param {object} [options]
 * @param {number} [options.minScore=0.85]
 * @param {number} [options.tieThreshold=0.05]
 * @param {number} [options.limit=10]
 * @returns {Array<object>}
 */
const rankContactCandidates = (name, contacts = [], options = {}) => {
  const { minScore = 0.85, tieThreshold = 0.05, limit = 10 } = options;
  if (!Array.isArray(contacts) || contacts.length === 0) return [];

  const scored = contacts
    .filter((c) => c && typeof c === 'object')
    .map((contact) => {
      const { score, exactMatch, matchedOn } = scoreContact(name, contact);
      return {
        ...contact,
        score,
        exactMatch,
        matchedOn,
        transferCount: toFrequency(contact),
        lastTransferMs: toEpochMs(contact.lastTransferAt),
      };
    })
    .filter(({ score }) => score > minScore);

  if (scored.length === 0) return [];

  const topScore = Math.max(...scored.map((c) => c.score));

  const withinBand = scored.filter(({ score }) => topScore - score <= tieThreshold);

  withinBand.sort((a, b) => {
    if (a.exactMatch !== b.exactMatch) return a.exactMatch ? -1 : 1;
    if (Math.abs(b.score - a.score) > tieThreshold) return b.score - a.score;
    if (b.transferCount !== a.transferCount) return b.transferCount - a.transferCount;
    if (b.lastTransferMs !== a.lastTransferMs) return b.lastTransferMs - a.lastTransferMs;
    return String(a.label || '').localeCompare(String(b.label || ''));
  });

  const seenTargets = new Set();
  const deduped = [];
  for (const entry of withinBand) {
    const key = entry.target || entry.phone || entry.label;
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    deduped.push(entry);
    if (deduped.length >= limit) break;
  }

  return deduped;
};

const matchContacts = (name, contacts) => (
  rankContactCandidates(name, contacts).map(({ label, target }) => ({ label, target }))
);

module.exports = {
  normalize,
  similarity,
  rankContactCandidates,
  matchContacts,
};
