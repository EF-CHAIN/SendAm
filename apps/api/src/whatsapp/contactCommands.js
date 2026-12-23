// Saved contact nicknames from chat (#1279): save, list and remove the Alias
// rows that the send flow already resolves (requestConfirmation looks up
// `alias` by `userId_alias` before anything else).
//
//   save <name> <phone or G-address>    enregistrer / guardar
//   contacts                            contactos
//   remove <name>                       supprimer / eliminar
//
// Overwriting a saved name is never silent: the reply asks the customer to
// resend the command with a trailing "replace" (remplacer / reemplazar).
// Nothing here touches a pending send, so these commands are safe mid-flow.

const { validateAddress } = require('../wallet/stellar.adapter');
const { canonicalizePhoneNumber, isValidPhoneNumber } = require('../utils/validators');
const { t } = require('../i18n/messages');

const SAVE_VERBS = ['save', 'enregistrer', 'guardar'];
const REMOVE_VERBS = ['remove', 'supprimer', 'eliminar'];
const LIST_WORDS = ['contacts', 'contactos'];
const REPLACE_WORDS = ['replace', 'remplacer', 'reemplazar'];
const REPLACE_WORD_BY_LOCALE = { en: 'replace', fr: 'remplacer', es: 'reemplazar' };

const MAX_NAME_LENGTH = 24;
const MAX_LISTED = 10;
const NAME_PATTERN = /^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u;

// Words the assistant treats as commands or replies. A contact with one of
// these names could never be addressed, or would hijack the command.
const RESERVED_NAMES = new Set([
  ...SAVE_VERBS, ...REMOVE_VERBS, ...LIST_WORDS, ...REPLACE_WORDS,
  'send', 'pay', 'transfer', 'to', 'balance', 'receive', 'history', 'transactions',
  'help', 'menu', 'hi', 'hello', 'yes', 'no', 'cancel', 'confirm', 'stop', 'start',
  'lang', 'language', 'langue', 'idioma', 'corridor', 'corridors', 'schedule',
  'schedules', 'pause', 'resume', 'voice', 'receipts', 'contact', 'me',
]);

const normalizeName = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();

const isValidName = (name) => name.length > 0
  && name.length <= MAX_NAME_LENGTH
  && NAME_PATTERN.test(name)
  // All digits would read as a PIN or an amount.
  && !/^[\d ]+$/.test(name)
  && !RESERVED_NAMES.has(name);

/** Resolve a target to its stored form, or null if it is neither a phone nor an address. */
const resolveTarget = (raw) => {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (/^G[A-Z2-7]{55}$/i.test(value) && validateAddress(value.toUpperCase())) {
    return { targetType: 'stellar_address', target: value.toUpperCase() };
  }
  if (/^\+?[\d\s().-]+$/.test(value) && isValidPhoneNumber(value)) {
    return { targetType: 'phone', target: canonicalizePhoneNumber(value) };
  }
  return null;
};

/** "+2348012345678" -> "+234****5678"; "GABC…" -> "GABC…WXYZ". */
const maskTarget = (target) => {
  const value = String(target || '');
  if (/^G[A-Z2-7]{55}$/.test(value)) return `${value.slice(0, 4)}…${value.slice(-4)}`;
  if (value.length <= 6) return '***';
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
};

/**
 * Split "save <name> <target> [replace]". The target is taken from the end, one
 * token first, then more tokens joined, so "save mama +234 801 234 5678" works
 * and a name may contain digits ("aunty 2").
 */
const parseSave = (rest) => {
  const tokens = rest.split(/\s+/).filter(Boolean);
  let replace = false;
  if (tokens.length && REPLACE_WORDS.includes(tokens[tokens.length - 1].toLowerCase())) {
    replace = true;
    tokens.pop();
  }
  if (tokens.length < 2) return { kind: 'save', usage: true };

  // Prefer the split that leaves a valid name ("mama +234 801 234 5678" must not
  // become name "mama +234"); otherwise keep the first target that resolves so
  // the reply can say what is wrong with the name.
  let fallback = null;
  for (let split = tokens.length - 1; split >= 1; split -= 1) {
    const rawTarget = tokens.slice(split).join(' ');
    const resolved = resolveTarget(rawTarget);
    if (!resolved) continue;
    const candidate = { kind: 'save', name: normalizeName(tokens.slice(0, split).join(' ')), rawTarget, replace, ...resolved };
    if (isValidName(candidate.name)) return candidate;
    fallback = fallback || candidate;
  }
  if (fallback) return fallback;
  return {
    kind: 'save',
    name: normalizeName(tokens.slice(0, -1).join(' ')),
    rawTarget: tokens[tokens.length - 1],
    replace,
    invalidTarget: true,
  };
};

/** Parse a contact command, or return null when the text is not one. */
const parseContactCommand = (text) => {
  const trimmed = String(text || '').trim();
  const [first = '', ...restTokens] = trimmed.split(/\s+/);
  const verb = first.toLowerCase();
  const rest = restTokens.join(' ');

  if (LIST_WORDS.includes(verb) && !rest) return { kind: 'list' };
  if (SAVE_VERBS.includes(verb)) return { verb, ...parseSave(rest) };
  if (REMOVE_VERBS.includes(verb)) {
    return rest ? { kind: 'remove', name: normalizeName(rest) } : { kind: 'remove', usage: true };
  }
  return null;
};

const handleSave = async ({ command, user, db, locale }) => {
  if (command.usage) return t('contact_save_usage', {}, locale);
  if (!isValidName(command.name)) {
    return t('contact_invalid_name', { max: MAX_NAME_LENGTH }, locale);
  }
  if (command.invalidTarget) {
    return t('contact_invalid_target', { target: command.rawTarget }, locale);
  }

  const key = { userId_alias: { userId: user.id, alias: command.name } };
  const existing = await db.alias.findUnique({ where: key });
  const saved = t('contact_saved', { name: command.name, target: maskTarget(command.target) }, locale);

  if (existing && existing.target === command.target) return saved;
  if (existing && !command.replace) {
    const replaceWord = REPLACE_WORD_BY_LOCALE[locale] || REPLACE_WORD_BY_LOCALE.en;
    return t('contact_exists', {
      name: command.name,
      existing: maskTarget(existing.target),
      target: maskTarget(command.target),
      command: `${command.verb} ${command.name} ${command.rawTarget} ${replaceWord}`,
    }, locale);
  }

  if (existing) {
    await db.alias.update({
      where: key,
      data: { target: command.target, targetType: command.targetType },
    });
  } else {
    await db.alias.create({
      data: {
        userId: user.id,
        alias: command.name,
        target: command.target,
        targetType: command.targetType,
      },
    });
  }
  return saved;
};

const handleList = async ({ user, db, locale }) => {
  const [aliases, total] = await Promise.all([
    db.alias.findMany({
      where: { userId: user.id },
      orderBy: { alias: 'asc' },
      take: MAX_LISTED,
      select: { alias: true, target: true },
    }),
    db.alias.count({ where: { userId: user.id } }),
  ]);
  if (!aliases.length) return t('contacts_empty', {}, locale);
  const lines = aliases.map(({ alias, target }) => `- ${alias}: ${maskTarget(target)}`);
  if (total > aliases.length) {
    lines.push(t('contacts_more', { count: total - aliases.length }, locale));
  }
  return t('contacts_header', { lines: lines.join('\n') }, locale);
};

const handleRemove = async ({ command, user, db, locale }) => {
  if (command.usage) return t('contact_remove_usage', {}, locale);
  const { count } = await db.alias.deleteMany({ where: { userId: user.id, alias: command.name } });
  return count
    ? t('contact_removed', { name: command.name }, locale)
    : t('contact_not_found', { name: command.name }, locale);
};

/**
 * Handle a contact command. Returns true when `text` was one (a reply has been
 * sent), false to let the rest of the pipeline handle it.
 */
const handleContactCommand = async ({ phoneNumber, user, text, notify, db }) => {
  const command = parseContactCommand(text);
  if (!command || !db.alias) return false;
  const locale = user.locale || 'en';

  let reply;
  if (command.kind === 'save') reply = await handleSave({ command, user, db, locale });
  else if (command.kind === 'list') reply = await handleList({ user, db, locale });
  else reply = await handleRemove({ command, user, db, locale });

  await notify(phoneNumber, reply);
  return true;
};

module.exports = {
  handleContactCommand,
  parseContactCommand,
  maskTarget,
  MAX_LISTED,
};
