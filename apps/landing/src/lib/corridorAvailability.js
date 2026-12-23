// Availability per corridor, for the corridor pages (/corridors/:id). Kept out of corridors.js on
// purpose: corridors.js ships in the home page's entry chunk, and this data is only needed by the
// lazily loaded corridor pages.
import { CORRIDORS } from './corridors.js';

/**
 * What each availability means, in words a sender can rely on. Keep these honest: a route is only
 * `live` once real money can move on it end to end. SendAm runs on Stellar testnet until the
 * compliance review and mainnet launch (see ROADMAP.md), so every route is `testnet` today.
 */
export const CORRIDOR_AVAILABILITY = {
  live: {
    label: 'Live',
    description: 'You can send real money on this route today.',
  },
  testnet: {
    label: 'Testnet preview',
    description:
      'This route runs on the Stellar test network. You can try the full flow in WhatsApp, but no real money moves yet.',
  },
  planned: {
    label: 'Planned',
    description: 'This route is on our roadmap. It is not available yet.',
  },
};

/** Availability of each corridor in CORRIDORS, by id. Update a route here when it goes live. */
export const AVAILABILITY_BY_CORRIDOR = {
  'uk-ng': 'testnet',
  'us-gh': 'testnet',
  'eu-ke': 'testnet',
  'us-ng': 'testnet',
  'uk-ke': 'testnet',
};

/** The corridor with this id (for example `uk-ng`) with its availability, or undefined. */
export function getCorridor(id) {
  const corridor = CORRIDORS.find((c) => c.id === id);
  if (!corridor) return undefined;
  return { ...corridor, availability: AVAILABILITY_BY_CORRIDOR[corridor.id] ?? 'planned' };
}
