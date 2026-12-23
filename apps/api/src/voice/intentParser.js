/**
 * Natural Language Intent Parser for Multilingual African Corridors
 * Supports English, Nigerian Pidgin, Hausa, Yoruba, Igbo, Swahili,
 * Ghanaian English/Pidgin, and French.
 *
 * Recognizes regional slang, currency keywords and symbols (k, ₦, $, €, £, ₵,
 * KSh, FCFA, quid, dubu, naira, cedis, bob, etc.), number words, recipient
 * contact names, and returns explicit clarification intents for negative,
 * zero, or ambiguous amounts.
 */

const NUMBER_WORDS = {
  // English
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000, million: 1000000,

  // Hausa
  daya: 1, biyu: 2, uku: 3, hudu: 4, biyar: 5,
  shida: 6, bakwai: 7, takwas: 8, tara: 9, goma: 10,
  ashirin: 20, talatin: 30, 'arba\'in': 40, arbain: 40, hamsin: 50,
  tamanin: 80, dari: 100, dubu: 1000, miliyan: 1000000,

  // Yoruba
  okan: 1, kan: 1, meji: 2, eji: 2, meta: 3, eta: 3,
  merin: 4, erin: 4, marun: 5, arun: 5, mefa: 6, efa: 6,
  meje: 7, eje: 7, mejo: 8, ejo: 8, mesan: 9, esan: 9,
  mewaa: 10, mewa: 10, ewa: 10, ogun: 20, ogbon: 30, ogoji: 40,
  aadota: 50, adota: 50, ogorun: 100, egberun: 1000,

  // Igbo
  otu: 1, abuo: 2, 'abụọ': 2, ato: 3, 'atọ': 3, ano: 4, 'anọ': 4,
  ise: 5, isii: 6, asaa: 7, asato: 8, 'asatọ': 8, itoolu: 9, iteghete: 9,
  iri: 10, nari: 100, 'narị': 100, puku: 1000,

  // Swahili
  moja: 1, mbili: 2, tatu: 3, nne: 4, tano: 5,
  sita: 6, saba: 7, nane: 8, tisa: 9, kumi: 10,
  ishirini: 20, thelathini: 30, arobaini: 40, hamsini: 50,
  mia: 100, elfu: 1000, milioni: 1000000,

  // French
  un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5,
  sept: 7, huit: 8, neuf: 9, dix: 10,
  vingt: 20, trente: 30, quarante: 40, cinquante: 50,
  cent: 100, cents: 100, mille: 1000, milles: 1000,
};

const CURRENCY_MAP = {
  // Nigeria
  naira: 'NGN',
  nairas: 'NGN',
  ngn: 'NGN',
  kobo: 'NGN',
  dubu: 'NGN', // Hausa default

  // Ghana
  cedi: 'GHS',
  cedis: 'GHS',
  ghs: 'GHS',
  pesewa: 'GHS',
  pesewas: 'GHS',

  // Kenya / East Africa
  shilling: 'KES',
  shillings: 'KES',
  shilingi: 'KES',
  shillingi: 'KES',
  kes: 'KES',
  ksh: 'KES',
  bob: 'KES',

  // Francophone West / Central Africa
  fcfa: 'XOF',
  cfa: 'XOF',
  xof: 'XOF',
  franc: 'XOF',
  francs: 'XOF',
  xaf: 'XAF',

  // US / Global
  usd: 'USD',
  dollar: 'USD',
  dollars: 'USD',
  bucks: 'USD',
  buck: 'USD',

  // Eurozone
  eur: 'EUR',
  euro: 'EUR',
  euros: 'EUR',

  // Crypto / Native
  xlm: 'XLM',
  usdc: 'USDC',
  usdt: 'USDT',

  // UK
  quid: 'GBP',
  pound: 'GBP',
  pounds: 'GBP',
  gbp: 'GBP',
};

const CURRENCY_SYMBOL_PATTERNS = [
  { regex: /GH₵/gi, currency: 'GHS' },
  { regex: /US\$/gi, currency: 'USD' },
  { regex: /(?:^|(?<=\s))KSh(?=\s*[-+\d.,]|$)/gi, currency: 'KES' },
  { regex: /₦/g, currency: 'NGN' },
  { regex: /₵/g, currency: 'GHS' },
  { regex: /\$/g, currency: 'USD' },
  { regex: /€/g, currency: 'EUR' },
  { regex: /£/g, currency: 'GBP' },
];

// Words that indicate an action to transfer / send
const SEND_VERBS = [
  // English / Pidgin
  'send', 'transfer', 'pay', 'dash', 'give', 'wire', 'drop', 'throw', 'credit', 'settle',
  // Hausa
  'ba', 'bada', 'aika', 'tura',
  // Yoruba
  'fi', 'gbe', 'san', 'ranse',
  // Igbo
  'zipu', 'ziga', 'nye', 'kwuo', 'kwụọ',
  // Swahili
  'tuma', 'lipa', 'hamisha', 'peana',
  // French
  'envoyer', 'envoie', 'envoyez', 'transferer', 'transférer', 'transfere', 'transfère',
  'payer', 'paie', 'paye', 'payez', 'virer', 'vire',
];

const POST_MULTIPLIED_THOUSANDS = new Set(['dubu', 'elfu', 'egberun', 'puku']);
const POST_MULTIPLIED_HUNDREDS = new Set(['dari', 'mia', 'ogorun', 'nari', 'narị']);
const THOUSAND_WORDS = new Set(['thousand', 'dubu', 'egberun', 'elfu', 'puku', 'mille', 'milles']);
const HUNDRED_WORDS = new Set(['hundred', 'dari', 'ogorun', 'mia', 'nari', 'narị', 'cent', 'cents']);
const MILLION_WORDS = new Set(['million', 'miliyan', 'milioni']);

// Strict numeric formats (no leading/trailing/multiple dots, valid thousands grouping, no trailing junk)
const VALID_PLAIN_NUMBER_RE = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
const VALID_K_SUFFIX_RE = /^((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)k$/i;
const VALID_M_SUFFIX_RE = /^((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)m$/i;

const LEADING_POLITE_RE =
  /^(?:abeg|biko|please|pls|plz|oya|kindly|bro|bros|boss|chairman|jowo|jọwọ|tafadhali|svp|stp|s'il\s+te\s+pla[iî]t|s'il\s+vous\s+pla[iî]t|make\s+you|help\s+me)(?:[\s,]+)/i;
const TRAILING_POLITE_RE =
  /(?:[\s,]+)(?:abeg|biko|please|pls|plz|svp|stp|jowo|jọwọ|tafadhali)[.!?]*$/i;

const RESERVED_NON_RECIPIENTS = new Set([
  'to', 'for', 'give', 'from', 'with', 'in', 'on', 'at', 'of',
  'ga', 'wa', 'ma', 'si', 'fun', 'kwa', 'nye', 'maka', 'a', 'à', 'pour', 'vers',
  'k', 'm', 'or', 'ou', 'ko', 'maybe', 'around', 'about', 'approx', 'approximately',
  'between', 'some', 'money', 'cash', 'minus', 'negative', 'moins',
]);

function normalizeFloat(value) {
  return Number(value.toPrecision(12));
}

/**
 * Parses numeric text that may include numbers, words ("two k", "dubu biyar",
 * "elfu mbili", "puku ise", "deux mille"), or strict shorthand multipliers
 * like "5k", "2.5k", "10k", "1.5m".
 *
 * Rejects malformed tokens, false-positive suffixes ("5kilo", "5kk", "2.5.5k",
 * ".k", standalone "k"), negative values, and unrecognized trailing tokens.
 */
function parseVernacularAmount(rawTokens) {
  if (!Array.isArray(rawTokens) || rawTokens.length === 0) return null;

  const tokens = rawTokens
    .map((t) => String(t).toLowerCase().trim())
    .filter((t) => t.length > 0);

  if (tokens.length === 0) return null;

  // Fast path for a single token
  if (tokens.length === 1) {
    const single = tokens[0];
    const kMatch = single.match(VALID_K_SUFFIX_RE);
    if (kMatch) {
      const numeric = parseFloat(kMatch[1].replace(/,/g, ''));
      return normalizeFloat(numeric * 1000);
    }

    const mMatch = single.match(VALID_M_SUFFIX_RE);
    if (mMatch) {
      const numeric = parseFloat(mMatch[1].replace(/,/g, ''));
      return normalizeFloat(numeric * 1000000);
    }

    if (VALID_PLAIN_NUMBER_RE.test(single)) {
      return parseFloat(single.replace(/,/g, ''));
    }
  }

  let total = 0;
  let current = 0;
  let foundAny = false;
  let lastNumericKind = null; // 'number' | 'k_suffix' | 'word_small' | 'thousand_word' | 'hundred_word' | 'million_word'

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    // Strict shorthand like "2k" or "2.5k"
    const kMatch = token.match(VALID_K_SUFFIX_RE);
    if (kMatch) {
      if (lastNumericKind === 'number' || lastNumericKind === 'k_suffix') {
        // Two independent numeric amounts in sequence (e.g. "5k 10k") -> ambiguous
        return null;
      }
      const val = normalizeFloat(parseFloat(kMatch[1].replace(/,/g, '')) * 1000);
      total += current + val;
      current = 0;
      foundAny = true;
      lastNumericKind = 'k_suffix';
      continue;
    }

    // Strict shorthand like "1m" or "1.5m"
    const mMatch = token.match(VALID_M_SUFFIX_RE);
    if (mMatch) {
      if (lastNumericKind === 'number' || lastNumericKind === 'k_suffix') {
        return null;
      }
      const val = normalizeFloat(parseFloat(mMatch[1].replace(/,/g, '')) * 1000000);
      total += current + val;
      current = 0;
      foundAny = true;
      lastNumericKind = 'k_suffix';
      continue;
    }

    // Direct numeric token
    if (VALID_PLAIN_NUMBER_RE.test(token)) {
      if (lastNumericKind === 'number' || lastNumericKind === 'k_suffix') {
        // Two plain numbers back-to-back (e.g. "500 1000") -> ambiguous
        return null;
      }
      current += parseFloat(token.replace(/,/g, ''));
      foundAny = true;
      lastNumericKind = 'number';
      continue;
    }

    // Word representation
    const wordVal = NUMBER_WORDS[token];
    if (wordVal !== undefined) {
      foundAny = true;
      if (THOUSAND_WORDS.has(token)) {
        if (current === 0) {
          current = 1000;
        } else {
          current = normalizeFloat(current * 1000);
        }
        total += current;
        current = 0;
        lastNumericKind = 'thousand_word';
      } else if (HUNDRED_WORDS.has(token)) {
        if (current === 0) {
          current = 100;
        } else {
          current = normalizeFloat(current * 100);
        }
        lastNumericKind = 'hundred_word';
      } else if (MILLION_WORDS.has(token)) {
        if (current === 0) {
          current = 1000000;
        } else {
          current = normalizeFloat(current * 1000000);
        }
        total += current;
        current = 0;
        lastNumericKind = 'million_word';
      } else {
        // Post-multiplied vernacular scales:
        // "dubu biyar" (Hausa: 1000 * 5), "elfu mbili" (Swahili: 1000 * 2),
        // "egberun meji" (Yoruba: 1000 * 2), "puku ise" (Igbo: 1000 * 5)
        const prev = i > 0 ? tokens[i - 1] : '';
        if (POST_MULTIPLIED_THOUSANDS.has(prev)) {
          total -= 1000;
          total += 1000 * wordVal;
        } else if (POST_MULTIPLIED_HUNDREDS.has(prev)) {
          current = 100 * wordVal;
        } else {
          current += wordVal;
        }
        lastNumericKind = 'word_small';
      }
      continue;
    }

    // Spaced "k" multiplier is ONLY valid when preceded by a numeric value (e.g. "two k", "5 k")
    if (token === 'k') {
      if (current === 0) {
        return null;
      }
      current = normalizeFloat(current * 1000);
      total += current;
      current = 0;
      lastNumericKind = 'k_suffix';
      continue;
    }

    // Any unrecognized token invalidates the amount (prevents false positives like "5k or 10k" or "5kilo")
    return null;
  }

  total += current;
  return foundAny ? normalizeFloat(total) : null;
}

/**
 * Extracts memo if present ("with memo: rent", "memo text: groceries", etc.)
 */
function extractMemo(text) {
  const memoMatch = text.match(/(?:\bwith\s+memo\b|\bmemo\b)(?::|\s+)?(?:(text|id|hash|return):)?\s*([^\s]+)/i);
  if (memoMatch) {
    return {
      memo: memoMatch[2],
      memoType: memoMatch[1] ? memoMatch[1].toLowerCase() : 'text',
      cleanedText: text.replace(memoMatch[0], '').trim(),
    };
  }
  return { memo: undefined, memoType: undefined, cleanedText: text };
}

/**
 * Strips leading and trailing conversational/polite words (abeg, biko, please, svp, etc.)
 */
function stripPoliteAffixes(text) {
  let result = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = result.replace(LEADING_POLITE_RE, '').trim();
    if (next === result) break;
    result = next;
  }
  result = result.replace(TRAILING_POLITE_RE, '').trim();
  return result;
}

/**
 * Extracts currency symbols and keywords from an amount substring.
 * Flags conflicting currencies (e.g. "$50 naira" or "₦5k USD").
 */
function extractCurrency(rawAmountPart) {
  let working = String(rawAmountPart || '').trim();
  const detectedCurrencies = new Set();

  for (const { regex, currency } of CURRENCY_SYMBOL_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(working)) {
      detectedCurrencies.add(currency);
      regex.lastIndex = 0;
      working = working.replace(regex, ' ').trim();
    }
  }

  for (const [kw, curr] of Object.entries(CURRENCY_MAP)) {
    // Keep "dubu" intact in working text because it is also a Hausa number word
    const reg = new RegExp(`\\b${kw}\\b`, 'gi');
    if (reg.test(working)) {
      detectedCurrencies.add(curr);
      if (kw !== 'dubu') {
        working = working.replace(reg, ' ').trim();
      }
    }
  }

  working = working.replace(/\s+/g, ' ').trim();

  if (detectedCurrencies.size > 1) {
    return {
      currency: null,
      conflictingCurrency: true,
      cleaned: working,
    };
  }

  return {
    currency: detectedCurrencies.size === 1 ? [...detectedCurrencies][0] : null,
    conflictingCurrency: false,
    cleaned: working,
  };
}

function buildClarification(reason, message, originalInput, meta = {}) {
  return {
    action: 'CLARIFY',
    needsClarification: true,
    reason,
    message,
    originalInput,
    ...(meta.language ? { language: meta.language } : {}),
    ...(meta.amount !== undefined ? { amount: meta.amount } : {}),
    ...(meta.currency ? { currency: meta.currency } : {}),
    ...(meta.recipient ? { recipient: meta.recipient } : {}),
  };
}

/**
 * Evaluates a candidate amount substring, returning either { amount, currency }
 * or { clarification } for negative, zero, conflicting-currency, or ambiguous amounts.
 */
function evaluateAmount(rawAmountPart, { defaultCurrency, language, recipient, rawInput }) {
  const trimmed = String(rawAmountPart || '').trim();
  if (!trimmed) {
    return {
      clarification: buildClarification(
        'AMBIGUOUS_AMOUNT',
        'Please specify a valid amount to send.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  const { currency, conflictingCurrency, cleaned } = extractCurrency(trimmed);

  if (conflictingCurrency) {
    return {
      clarification: buildClarification(
        'AMBIGUOUS_AMOUNT',
        'Conflicting currencies detected. Please specify a single currency.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  // Detect negative amounts (e.g. "-5k", "- 500", "-$20", "$-20", "minus 500", "moins 20")
  if (/^-\s*(?:\d|\.)/.test(cleaned) || /^(?:minus|negative|moins)\b/i.test(cleaned)) {
    return {
      clarification: buildClarification(
        'NEGATIVE_AMOUNT',
        'Amount cannot be negative. Please provide a positive amount.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  // Detect ranges, slashes, approximations, or explicit choice cues (e.g. "5k-10k", "5k or 10k", "~5k")
  if (
    /\d[kKmM]?\s*[-–—/]\s*\d/.test(cleaned)
    || /[~±]/.test(cleaned)
    || /\b(?:or|ou|ko|maybe|around|about|approx|approximately|roughly|between|to)\b/i.test(cleaned)
  ) {
    return {
      clarification: buildClarification(
        'AMBIGUOUS_AMOUNT',
        'Amount is ambiguous. Please specify a single exact amount.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  const amount = parseVernacularAmount(cleaned.split(/\s+/));
  if (amount === null || !Number.isFinite(amount)) {
    return {
      clarification: buildClarification(
        'AMBIGUOUS_AMOUNT',
        'Could not understand the amount. Please specify a clear numeric amount.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  if (amount < 0) {
    return {
      clarification: buildClarification(
        'NEGATIVE_AMOUNT',
        'Amount cannot be negative. Please provide a positive amount.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  if (amount === 0) {
    return {
      clarification: buildClarification(
        'ZERO_AMOUNT',
        'Amount must be greater than zero. Please specify a valid positive amount.',
        rawInput,
        { language, recipient },
      ),
    };
  }

  return {
    amount,
    currency: currency || defaultCurrency,
  };
}

function isValidRecipientCandidate(token) {
  if (!token) return false;
  const lower = token.toLowerCase();
  if (RESERVED_NON_RECIPIENTS.has(lower)) return false;
  if (NUMBER_WORDS[lower] !== undefined) return false;
  if (CURRENCY_MAP[lower] !== undefined) return false;
  if (/[₦$€£₵]/.test(token)) return false;
  if (/^[-+]?\d/.test(token)) return false;
  return /^[\p{L}][\p{L}\p{N}_.-]*$/u.test(token);
}

function buildSendResult({ amount, currency, recipient, language, memo, memoType }) {
  return {
    action: 'SEND',
    amount,
    currency,
    recipient,
    language,
    ...(memo ? { memo, memoType } : {}),
  };
}

/**
 * Primary intent parser function.
 * Parses input text and returns a structured SEND object:
 * { action: 'SEND', amount: 2000, currency: 'NGN', recipient: 'Emeka', language: 'english_pidgin' }
 *
 * Returns an explicit CLARIFY intent when a send command contains a negative,
 * zero, or ambiguous amount, or is missing a recipient.
 * Returns null for non-payment utterances.
 */
function parseRegionalIntent(input) {
  if (!input || typeof input !== 'string') return null;

  const raw = input.trim();
  if (!raw) return null;

  const { memo, memoType, cleanedText } = extractMemo(raw);
  const normalized = stripPoliteAffixes(cleanedText);
  if (!normalized) return null;

  // Pattern A: Hausa patterns
  // "Ba Aminu dubu biyar", "Ba Aminu 5000", "Aika dubu biyu ga Fatima", "Tura dubu goma ga Musa"
  const hausaBaMatch = normalized.match(/^(?:ba|bada)\s+([\p{L}][\p{L}\p{N}_.-]*)\s+(.+)$/iu);
  if (hausaBaMatch && isValidRecipientCandidate(hausaBaMatch[1].trim())) {
    const recipient = hausaBaMatch[1].trim();
    const evaluated = evaluateAmount(hausaBaMatch[2], {
      defaultCurrency: 'NGN',
      language: 'hausa',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'hausa', memo, memoType });
  }

  const hausaAikaMatch = normalized.match(/^(?:aika|tura)\s+(.+)\s+(?:ga|wa|ma)\s+([\p{L}\p{N}_+.-]+)$/iu);
  if (hausaAikaMatch) {
    const recipient = hausaAikaMatch[2].trim();
    const evaluated = evaluateAmount(hausaAikaMatch[1], {
      defaultCurrency: 'NGN',
      language: 'hausa',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'hausa', memo, memoType });
  }

  // Pattern B: Yoruba patterns
  // "Fi egberun meji ranse si Tayo", "Fi 2k naira ranse si Bola", "Gbe 5000 naira fun Ade", "San egberun marun fun Femi"
  const yorubaFiMatch = normalized.match(/^fi\s+(.+)\s+ranse\s+si\s+([\p{L}\p{N}_+.-]+)$/iu);
  if (yorubaFiMatch) {
    const recipient = yorubaFiMatch[2].trim();
    const evaluated = evaluateAmount(yorubaFiMatch[1], {
      defaultCurrency: 'NGN',
      language: 'yoruba',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'yoruba', memo, memoType });
  }

  const yorubaGbeMatch = normalized.match(/^(?:gbe|san|fi)\s+(.+)\s+fun\s+([\p{L}\p{N}_+.-]+)$/iu);
  if (yorubaGbeMatch) {
    const recipient = yorubaGbeMatch[2].trim();
    const evaluated = evaluateAmount(yorubaGbeMatch[1], {
      defaultCurrency: 'NGN',
      language: 'yoruba',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'yoruba', memo, memoType });
  }

  // Pattern C: Igbo patterns
  // "Zipu 5k nye Chidi", "Biko zipu puku ise nye Ada", "Ziga puku abuo nye Emeka", "Nye Ngozi 3k"
  const igboZipuMatch = normalized.match(/^(?:zipu|ziga|kwuo|kwụọ)\s+(.+)\s+(?:nye|maka)\s+([\p{L}\p{N}_+.-]+)$/iu);
  if (igboZipuMatch) {
    const recipient = igboZipuMatch[2].trim();
    const evaluated = evaluateAmount(igboZipuMatch[1], {
      defaultCurrency: 'NGN',
      language: 'igbo',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'igbo', memo, memoType });
  }

  const igboNyeMatch = normalized.match(/^nye\s+([\p{L}][\p{L}\p{N}_.-]*)\s+(.+)$/iu);
  if (igboNyeMatch && isValidRecipientCandidate(igboNyeMatch[1].trim())) {
    const recipient = igboNyeMatch[1].trim();
    const evaluated = evaluateAmount(igboNyeMatch[2], {
      defaultCurrency: 'NGN',
      language: 'igbo',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'igbo', memo, memoType });
  }

  // Pattern D: Swahili patterns
  // "Tuma elfu mbili kwa Juma", "Lipa elfu moja shillingi kwa Mwangi", "Hamisha mia tano kwa Asha"
  const swahiliMatch = normalized.match(/^(?:tuma|lipa|hamisha|peana)\s+(.+)\s+kwa\s+([\p{L}\p{N}_+.-]+)$/iu);
  if (swahiliMatch) {
    const recipient = swahiliMatch[2].trim();
    const evaluated = evaluateAmount(swahiliMatch[1], {
      defaultCurrency: 'KES',
      language: 'swahili',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'swahili', memo, memoType });
  }

  // Pattern E: French patterns
  // "envoyer 20 USDC à Amadou", "envoie 5000 FCFA a Fatou", "transférer €30 pour Jean"
  const frenchMatch = normalized.match(
    /^(?:envoyer|envoie|envoyez|transf[eéè]rer|transf[eéè]re|payer|paie|paye|payez|virer|vire)\s+(.+)\s+(?:à|a|pour|vers)\s+([\p{L}\p{N}_+.-]+)$/iu,
  );
  if (frenchMatch) {
    const recipient = frenchMatch[2].trim();
    const evaluated = evaluateAmount(frenchMatch[1], {
      defaultCurrency: 'XOF',
      language: 'french',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'french', memo, memoType });
  }

  // Pattern F: English, Nigerian Pidgin, Ghanaian English
  // "Send two k to Emeka", "abeg send 5k to Chidi", "transfer 5k naira give Chidi", "pay 50 cedis to Kofi"
  const englishRegex = /^(?:send|transfer|pay|dash|give|wire|drop|throw|credit|settle)\s+(.+)\s+(?:to|give|for)\s+(.+)$/i;
  const engMatch = normalized.match(englishRegex);
  if (engMatch) {
    const recipient = engMatch[2].trim();
    const evaluated = evaluateAmount(engMatch[1], {
      defaultCurrency: 'NGN',
      language: 'english_pidgin',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'english_pidgin', memo, memoType });
  }

  // Pattern G: Inverted English/Pidgin format
  // "Pay Kofi 50 cedis", "Dash Emeka 2k", "Send Amina 5000 naira", "Abeg dash Emeka 2.5k"
  const invertedRegex = /^(?:send|transfer|pay|dash|give|credit|settle)\s+([\p{L}][\p{L}\p{N}_.-]*)\s+(.+)$/iu;
  const invMatch = normalized.match(invertedRegex);
  if (invMatch && isValidRecipientCandidate(invMatch[1].trim())) {
    const recipient = invMatch[1].trim();
    const evaluated = evaluateAmount(invMatch[2], {
      defaultCurrency: 'NGN',
      language: 'english_pidgin',
      recipient,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;
    return buildSendResult({ ...evaluated, recipient, language: 'english_pidgin', memo, memoType });
  }

  // Pattern H: Incomplete send commands (e.g. "envoyer 20 USDC", "send 5k", "send -5k", "send to Chidi")
  const incompleteMatch = normalized.match(
    /^(envoyer|envoie|envoyez|transf[eéè]rer|transf[eéè]re|payer|paie|paye|payez|virer|vire|send|transfer|pay|dash|give|wire|drop|throw|credit|settle|aika|tura|zipu|ziga|kwuo|kwụọ|tuma|lipa|hamisha|peana)\s+(.+)$/iu,
  );
  if (incompleteMatch) {
    const verb = incompleteMatch[1].toLowerCase();
    const rest = incompleteMatch[2].trim();

    let language = 'english_pidgin';
    let defaultCurrency = 'NGN';
    if (/^(?:envoyer|envoie|envoyez|transf[eéè]rer|transf[eéè]re|payer|paie|paye|payez|virer|vire)$/i.test(verb)) {
      language = 'french';
      defaultCurrency = 'XOF';
    } else if (/^(?:aika|tura)$/i.test(verb)) {
      language = 'hausa';
    } else if (/^(?:zipu|ziga|kwuo|kwụọ)$/i.test(verb)) {
      language = 'igbo';
    } else if (/^(?:tuma|lipa|hamisha|peana)$/i.test(verb)) {
      language = 'swahili';
      defaultCurrency = 'KES';
    }

    // e.g. "send to Chidi" (preposition + recipient, no amount)
    const missingAmountMatch = rest.match(/^(?:to|give|for|à|a|pour|vers|ga|wa|ma|nye|maka|kwa)\s+([\p{L}\p{N}_+.-]+)$/iu);
    if (missingAmountMatch) {
      return buildClarification(
        'AMBIGUOUS_AMOUNT',
        'Please specify an amount to send.',
        raw,
        { language, recipient: missingAmountMatch[1].trim() },
      );
    }

    // Evaluate amount first so negative/zero/ambiguous amounts report their specific reason
    const evaluated = evaluateAmount(rest, {
      defaultCurrency,
      language,
      rawInput: raw,
    });
    if (evaluated.clarification) return evaluated.clarification;

    return buildClarification(
      'MISSING_RECIPIENT',
      'Please specify who you want to send this payment to.',
      raw,
      {
        language,
        amount: evaluated.amount,
        currency: evaluated.currency,
      },
    );
  }

  return null;
}

module.exports = {
  parseRegionalIntent,
  parseVernacularAmount,
  NUMBER_WORDS,
  CURRENCY_MAP,
  SEND_VERBS,
};
