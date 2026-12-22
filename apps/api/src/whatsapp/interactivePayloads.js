'use strict';

/**
 * WhatsApp Cloud API Interactive Message Limits & Specifications
 * Reference: Meta WhatsApp Business Platform Cloud API documentation
 */
const LIMITS = Object.freeze({
  BUTTON_MIN_COUNT: 1,
  BUTTON_MAX_COUNT: 3,
  BUTTON_TITLE_MAX_LENGTH: 20,
  BUTTON_ID_MAX_LENGTH: 256,
  LIST_MIN_TOTAL_ROWS: 1,
  LIST_MAX_TOTAL_ROWS: 10,
  LIST_BUTTON_TITLE_MAX_LENGTH: 20,
  SECTION_TITLE_MAX_LENGTH: 24,
  ROW_TITLE_MAX_LENGTH: 24,
  ROW_ID_MAX_LENGTH: 200,
  ROW_DESCRIPTION_MAX_LENGTH: 72,
  BODY_TEXT_MAX_LENGTH: 1024,
  HEADER_TEXT_MAX_LENGTH: 60,
  FOOTER_TEXT_MAX_LENGTH: 60,
});

/**
 * Sanitize and enforce max string length without throwing or splitting UTF-16 surrogate pairs
 */
const truncate = (val, maxLen) => {
  if (val === undefined || val === null) return '';
  const cleaned = String(val).trim();
  if (cleaned.length <= maxLen) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out.trim();
};

/**
 * Produces a unique, length-bounded identifier against a seen set.
 */
const ensureUniqueId = (rawId, maxLen, seenIds, fallbackPrefix, index) => {
  const base = truncate(rawId, maxLen) || `${fallbackPrefix}_${index + 1}`;
  if (!seenIds.has(base)) {
    seenIds.add(base);
    return base;
  }

  let suffixNum = 2;
  while (suffixNum < 10000) {
    const suffix = `_${suffixNum}`;
    const candidate = `${truncate(base, Math.max(1, maxLen - suffix.length))}${suffix}`;
    if (!seenIds.has(candidate)) {
      seenIds.add(candidate);
      return candidate;
    }
    suffixNum += 1;
  }

  throw new Error(`Unable to generate unique id for "${base}"`);
};

/**
 * Format optional header (text or media object)
 */
const formatHeader = (header) => {
  if (!header) return null;
  if (typeof header === 'string') {
    const text = truncate(header, LIMITS.HEADER_TEXT_MAX_LENGTH);
    return text ? { type: 'text', text } : null;
  }
  if (typeof header === 'object' && header.type) {
    if (header.type === 'text') {
      const text = truncate(header.text, LIMITS.HEADER_TEXT_MAX_LENGTH);
      return text ? { type: 'text', text } : null;
    }
    return header;
  }
  return null;
};

/**
 * Format optional footer (text only)
 */
const formatFooter = (footer) => {
  if (!footer) return null;
  const text = typeof footer === 'string' ? truncate(footer, LIMITS.FOOTER_TEXT_MAX_LENGTH) : truncate(footer.text, LIMITS.FOOTER_TEXT_MAX_LENGTH);
  return text ? { text } : null;
};

/**
 * Builds a WhatsApp Quick Reply button interactive payload.
 *
 * @param {string} bodyText - Main text message body (max 1024 chars).
 * @param {Array<string|{id: string, title: string}>} buttons - 1 to 3 buttons.
 * @param {object} [options]
 * @param {string|object} [options.header] - Optional header (text <= 60 chars or media object).
 * @param {string|object} [options.footer] - Optional footer text (<= 60 chars).
 * @returns {object} WhatsApp interactive button payload.
 */
const buildQuickReplyButtons = (bodyText, buttons, options = {}) => {
  const text = truncate(bodyText, LIMITS.BODY_TEXT_MAX_LENGTH);
  if (!text) {
    throw new Error('Quick reply buttons require a non-empty body text');
  }

  if (!Array.isArray(buttons) || buttons.length < LIMITS.BUTTON_MIN_COUNT) {
    throw new Error(`Quick reply buttons must contain between ${LIMITS.BUTTON_MIN_COUNT} and ${LIMITS.BUTTON_MAX_COUNT} buttons (received ${buttons?.length ?? 0})`);
  }

  if (buttons.length > LIMITS.BUTTON_MAX_COUNT) {
    if (options.fallbackToList) {
      return sanitizeInteractivePayload(
        {
          type: 'button',
          body: { text },
          header: options.header,
          footer: options.footer,
          action: { buttons },
        },
        options
      );
    }
    throw new Error(`Quick reply buttons must contain between ${LIMITS.BUTTON_MIN_COUNT} and ${LIMITS.BUTTON_MAX_COUNT} buttons (received ${buttons.length})`);
  }

  const seenIds = new Set();
  const formattedButtons = buttons.map((btn, index) => {
    let rawId;
    let title;
    if (typeof btn === 'string') {
      rawId = btn.toLowerCase().replace(/\s+/g, '_');
      title = truncate(btn, LIMITS.BUTTON_TITLE_MAX_LENGTH);
    } else if (btn && typeof btn === 'object') {
      rawId = btn.id;
      title = truncate(btn.title, LIMITS.BUTTON_TITLE_MAX_LENGTH);
    } else {
      throw new Error(`Invalid button at index ${index}: must be a string or object with { id, title }`);
    }

    if (!title) {
      throw new Error(`Button at index ${index} must have a non-empty title`);
    }

    let id;
    if (options.deduplicateIds) {
      id = ensureUniqueId(rawId, LIMITS.BUTTON_ID_MAX_LENGTH, seenIds, 'btn', index);
    } else {
      id = truncate(rawId, LIMITS.BUTTON_ID_MAX_LENGTH) || `btn_${index + 1}`;
      if (seenIds.has(id)) {
        throw new Error(`Duplicate button id "${id}" at index ${index}`);
      }
      seenIds.add(id);
    }

    return {
      type: 'reply',
      reply: {
        id,
        title,
      },
    };
  });

  const payload = {
    type: 'button',
    body: { text },
    action: {
      buttons: formattedButtons,
    },
  };

  const header = formatHeader(options.header);
  if (header) payload.header = header;

  const footer = formatFooter(options.footer);
  if (footer) payload.footer = footer;

  return payload;
};

/**
 * Builds standard Quick Reply buttons for Payment Confirmation.
 * e.g. [Confirm Payment] and [Cancel]
 *
 * @param {object} params
 * @param {string|number} params.amount
 * @param {string} params.asset
 * @param {string} params.recipient - Destination or recipient name/label.
 * @param {string} [params.fee] - Optional fee string.
 * @param {string} [params.memo] - Optional memo text.
 * @param {string} [params.confirmId='confirm_payment'] - Callback id for confirm button.
 * @param {string} [params.cancelId='cancel_payment'] - Callback id for cancel button.
 * @param {string} [params.confirmTitle='Confirm Payment'] - Button title (max 20 chars).
 * @param {string} [params.cancelTitle='Cancel'] - Button title (max 20 chars).
 * @param {string} [params.bodyText] - Optional override for message body.
 * @param {string} [params.header] - Optional header text.
 * @param {string} [params.footer] - Optional footer text.
 * @returns {object} WhatsApp interactive button payload.
 */
const buildPaymentConfirmationButtons = ({
  amount,
  asset = 'XLM',
  recipient,
  fee,
  memo,
  confirmId = 'confirm_payment',
  cancelId = 'cancel_payment',
  confirmTitle = 'Confirm Payment',
  cancelTitle = 'Cancel',
  bodyText,
  header,
  footer = 'SendAm Instant Settlement',
} = {}) => {
  let text = bodyText;
  if (!text) {
    const lines = [
      `Please confirm your payment of ${amount} ${asset}`,
      `To: ${recipient}`,
    ];
    if (fee) lines.push(`Network Fee: ${fee} ${asset}`);
    if (memo) lines.push(`Memo: ${memo}`);
    lines.push('Tap Confirm to proceed or Cancel to abort.');
    text = lines.join('\n');
  }

  return buildQuickReplyButtons(
    text,
    [
      { id: confirmId, title: confirmTitle },
      { id: cancelId, title: cancelTitle },
    ],
    { header, footer }
  );
};

/**
 * Builds a WhatsApp List Menu interactive payload.
 *
 * @param {string} bodyText - Main text message body (max 1024 chars).
 * @param {string} buttonText - Action button label that opens the list (max 20 chars).
 * @param {Array<{title?: string, rows: Array<{id: string, title: string, description?: string}>}>} sections
 * @param {object} [options]
 * @param {string|object} [options.header]
 * @param {string|object} [options.footer]
 * @returns {object} WhatsApp interactive list payload.
 */
const buildListMenu = (bodyText, buttonText, sections, options = {}) => {
  const text = truncate(bodyText, LIMITS.BODY_TEXT_MAX_LENGTH);
  if (!text) {
    throw new Error('List menu requires a non-empty body text');
  }

  const btnText = truncate(buttonText, LIMITS.LIST_BUTTON_TITLE_MAX_LENGTH);
  if (!btnText) {
    throw new Error('List menu requires a non-empty button label (max 20 chars)');
  }

  if (!Array.isArray(sections) || sections.length === 0) {
    throw new Error('List menu must contain at least one section');
  }

  let totalRows = 0;
  const seenRowIds = new Set();

  const formattedSections = sections.map((sec, secIdx) => {
    if (!sec || typeof sec !== 'object' || !Array.isArray(sec.rows)) {
      throw new Error(`Section at index ${secIdx} must be an object with a rows array`);
    }

    const rows = sec.rows.map((row, rowIdx) => {
      totalRows += 1;
      if (!row || typeof row !== 'object') {
        throw new Error(`Row at section ${secIdx}, index ${rowIdx} must be an object with { id, title }`);
      }

      const id = truncate(row.id, LIMITS.ROW_ID_MAX_LENGTH);
      const title = truncate(row.title, LIMITS.ROW_TITLE_MAX_LENGTH);
      if (!id) throw new Error(`Row at section ${secIdx}, index ${rowIdx} must have a non-empty id`);
      if (!title) throw new Error(`Row at section ${secIdx}, index ${rowIdx} must have a non-empty title`);

      if (seenRowIds.has(id)) {
        throw new Error(`Duplicate row id "${id}" in list menu`);
      }
      seenRowIds.add(id);

      const formattedRow = { id, title };
      if (row.description) {
        const description = truncate(row.description, LIMITS.ROW_DESCRIPTION_MAX_LENGTH);
        if (description) formattedRow.description = description;
      }
      return formattedRow;
    });

    const formattedSection = { rows };
    if (sec.title) {
      const title = truncate(sec.title, LIMITS.SECTION_TITLE_MAX_LENGTH);
      if (title) formattedSection.title = title;
    }
    return formattedSection;
  });

  if (totalRows < LIMITS.LIST_MIN_TOTAL_ROWS || totalRows > LIMITS.LIST_MAX_TOTAL_ROWS) {
    throw new Error(`List menu must contain between ${LIMITS.LIST_MIN_TOTAL_ROWS} and ${LIMITS.LIST_MAX_TOTAL_ROWS} total rows across all sections (received ${totalRows})`);
  }

  const payload = {
    type: 'list',
    body: { text },
    action: {
      button: btnText,
      sections: formattedSections,
    },
  };

  const header = formatHeader(options.header);
  if (header) payload.header = header;

  const footer = formatFooter(options.footer);
  if (footer) payload.footer = footer;

  return payload;
};

/**
 * Builds standard Corridor Selection List Menu.
 * e.g. Nigeria to Ghana, Nigeria to Kenya, etc.
 *
 * @param {object} params
 * @param {Array<string|{id: string, title: string, description?: string}>} params.corridors
 * @param {string} [params.bodyText='Select payment corridor:']
 * @param {string} [params.buttonText='Select Corridor']
 * @param {string} [params.sectionTitle='Available Corridors']
 * @param {string} [params.header]
 * @param {string} [params.footer='SendAm Cross-Border Rails']
 * @returns {object} WhatsApp interactive list payload.
 */
const buildCorridorSelectionMenu = ({
  corridors = [
    { id: 'corridor:NGN:GHS', title: 'Nigeria -> Ghana', description: 'NGN to GHS via Mobile Money' },
    { id: 'corridor:NGN:KES', title: 'Nigeria -> Kenya', description: 'NGN to KES via M-Pesa' },
    { id: 'corridor:NGN:USDC', title: 'Nigeria -> USDC', description: 'NGN to Stellar USDC' },
    { id: 'corridor:USD:NGN', title: 'USA -> Nigeria', description: 'USD to NGN Bank Transfer' },
    { id: 'corridor:GHS:NGN', title: 'Ghana -> Nigeria', description: 'GHS to NGN Instant Bank' },
  ],
  bodyText = 'Select your remittance corridor to view live rates and routes:',
  buttonText = 'Select Corridor',
  sectionTitle = 'Available Corridors',
  header,
  footer = 'SendAm Cross-Border Rails',
} = {}) => {
  const rows = corridors.slice(0, LIMITS.LIST_MAX_TOTAL_ROWS).map((c, i) => {
    if (typeof c === 'string') {
      const normalized = c.trim().toUpperCase();
      return {
        id: `corridor:${normalized}`,
        title: truncate(c, LIMITS.ROW_TITLE_MAX_LENGTH),
        description: `Corridor ${normalized}`,
      };
    }
    return {
      id: c.id || `corridor:${i + 1}`,
      title: c.title,
      description: c.description,
    };
  });

  return buildListMenu(
    bodyText,
    buttonText,
    [{ title: sectionTitle, rows }],
    { header, footer }
  );
};

/**
 * Sanitizes any WhatsApp interactive button or list payload so it strictly
 * conforms to Meta Cloud API limits:
 *  - Truncates body, header, footer, button/row titles, IDs, section titles, and descriptions
 *  - Deduplicates duplicate button/row IDs (unless options.deduplicateIds === false)
 *  - Automatically falls back from reply buttons (> 3 items) to an interactive list (up to 10 rows)
 *  - Caps interactive lists at 10 total rows across all sections
 *
 * @param {object} interactivePayload
 * @param {object} [options]
 * @param {string} [options.listButtonText='Choose Option'] - Action button label when converting >3 buttons to a list.
 * @param {string} [options.listSectionTitle='Options'] - Section title when converting >3 buttons to a list.
 * @param {boolean} [options.deduplicateIds=true] - When true, disambiguates duplicate IDs; when false, throws on duplicates.
 * @returns {object} Sanitized Meta interactive payload.
 */
const sanitizeInteractivePayload = (interactivePayload, options = {}) => {
  if (!interactivePayload || typeof interactivePayload !== 'object' || !['button', 'list'].includes(interactivePayload.type)) {
    throw new Error('Invalid interactive payload: must be an interactive button or list object');
  }

  const deduplicateIds = options.deduplicateIds !== false;
  const rawBody = typeof interactivePayload.body === 'string'
    ? interactivePayload.body
    : interactivePayload.body?.text;
  const text = truncate(rawBody, LIMITS.BODY_TEXT_MAX_LENGTH);
  if (!text) {
    throw new Error('Interactive payload requires a non-empty body text');
  }

  const header = formatHeader(interactivePayload.header);
  const footer = formatFooter(interactivePayload.footer);

  if (interactivePayload.type === 'button') {
    const rawButtons = interactivePayload.action?.buttons;
    if (!Array.isArray(rawButtons) || rawButtons.length === 0) {
      throw new Error('Interactive button payload must contain at least one button');
    }

    const normalizedItems = [];
    for (let i = 0; i < rawButtons.length; i += 1) {
      const item = rawButtons[i];
      let rawId;
      let rawTitle;
      let rawDescription;
      if (typeof item === 'string') {
        rawId = item.toLowerCase().replace(/\s+/g, '_');
        rawTitle = item;
      } else if (item && typeof item === 'object') {
        const src = item.reply && typeof item.reply === 'object' ? item.reply : item;
        rawId = src.id;
        rawTitle = src.title;
        rawDescription = src.description;
      } else {
        continue;
      }
      const titleCheck = truncate(rawTitle, LIMITS.ROW_TITLE_MAX_LENGTH);
      if (!titleCheck) continue;
      normalizedItems.push({ rawId, rawTitle, rawDescription, index: i });
    }

    if (normalizedItems.length === 0) {
      throw new Error('Interactive button payload contains no valid buttons');
    }

    // Automatic fallback to interactive list when > 3 buttons
    if (normalizedItems.length > LIMITS.BUTTON_MAX_COUNT) {
      const seenRowIds = new Set();
      const rows = [];
      for (let i = 0; i < normalizedItems.length && rows.length < LIMITS.LIST_MAX_TOTAL_ROWS; i += 1) {
        const item = normalizedItems[i];
        let id;
        if (deduplicateIds) {
          id = ensureUniqueId(item.rawId, LIMITS.ROW_ID_MAX_LENGTH, seenRowIds, 'row', i);
        } else {
          id = truncate(item.rawId, LIMITS.ROW_ID_MAX_LENGTH) || `row_${i + 1}`;
          if (seenRowIds.has(id)) {
            throw new Error(`Duplicate row id "${id}" in interactive list fallback`);
          }
          seenRowIds.add(id);
        }
        const row = {
          id,
          title: truncate(item.rawTitle, LIMITS.ROW_TITLE_MAX_LENGTH),
        };
        if (item.rawDescription) {
          const description = truncate(item.rawDescription, LIMITS.ROW_DESCRIPTION_MAX_LENGTH);
          if (description) row.description = description;
        }
        rows.push(row);
      }

      const section = { rows };
      const sectionTitle = truncate(options.listSectionTitle || 'Options', LIMITS.SECTION_TITLE_MAX_LENGTH);
      if (sectionTitle) section.title = sectionTitle;

      const listPayload = {
        type: 'list',
        body: { text },
        action: {
          button: truncate(options.listButtonText || 'Choose Option', LIMITS.LIST_BUTTON_TITLE_MAX_LENGTH) || 'Choose Option',
          sections: [section],
        },
      };
      if (header) listPayload.header = header;
      if (footer) listPayload.footer = footer;
      return listPayload;
    }

    const seenButtonIds = new Set();
    const buttons = normalizedItems.map((item, idx) => {
      let id;
      if (deduplicateIds) {
        id = ensureUniqueId(item.rawId, LIMITS.BUTTON_ID_MAX_LENGTH, seenButtonIds, 'btn', idx);
      } else {
        id = truncate(item.rawId, LIMITS.BUTTON_ID_MAX_LENGTH) || `btn_${idx + 1}`;
        if (seenButtonIds.has(id)) {
          throw new Error(`Duplicate button id "${id}" at index ${idx}`);
        }
        seenButtonIds.add(id);
      }

      return {
        type: 'reply',
        reply: {
          id,
          title: truncate(item.rawTitle, LIMITS.BUTTON_TITLE_MAX_LENGTH),
        },
      };
    });

    const buttonPayload = {
      type: 'button',
      body: { text },
      action: { buttons },
    };
    if (header) buttonPayload.header = header;
    if (footer) buttonPayload.footer = footer;
    return buttonPayload;
  }

  // type === 'list'
  const rawSections = interactivePayload.action?.sections;
  if (!Array.isArray(rawSections) || rawSections.length === 0) {
    throw new Error('Interactive list payload must contain at least one section');
  }

  const seenRowIds = new Set();
  let remainingRows = LIMITS.LIST_MAX_TOTAL_ROWS;
  const sections = [];

  for (let secIdx = 0; secIdx < rawSections.length && remainingRows > 0; secIdx += 1) {
    const sec = rawSections[secIdx];
    if (!sec || typeof sec !== 'object' || !Array.isArray(sec.rows)) continue;

    const rows = [];
    for (let rowIdx = 0; rowIdx < sec.rows.length && remainingRows > 0; rowIdx += 1) {
      const row = sec.rows[rowIdx];
      if (!row || typeof row !== 'object') continue;
      const title = truncate(row.title, LIMITS.ROW_TITLE_MAX_LENGTH);
      if (!title) continue;

      let id;
      if (deduplicateIds) {
        id = ensureUniqueId(row.id, LIMITS.ROW_ID_MAX_LENGTH, seenRowIds, 'row', rowIdx);
      } else {
        id = truncate(row.id, LIMITS.ROW_ID_MAX_LENGTH) || `row_${rowIdx + 1}`;
        if (seenRowIds.has(id)) {
          throw new Error(`Duplicate row id "${id}" in list menu`);
        }
        seenRowIds.add(id);
      }

      const sanitizedRow = { id, title };
      if (row.description) {
        const description = truncate(row.description, LIMITS.ROW_DESCRIPTION_MAX_LENGTH);
        if (description) sanitizedRow.description = description;
      }
      rows.push(sanitizedRow);
      remainingRows -= 1;
    }

    if (rows.length > 0) {
      const formattedSection = { rows };
      if (sec.title) {
        const title = truncate(sec.title, LIMITS.SECTION_TITLE_MAX_LENGTH);
        if (title) formattedSection.title = title;
      }
      sections.push(formattedSection);
    }
  }

  if (sections.length === 0) {
    throw new Error('Interactive list payload contains no valid rows');
  }

  const listPayload = {
    type: 'list',
    body: { text },
    action: {
      button: truncate(interactivePayload.action?.button || options.listButtonText || 'Select Option', LIMITS.LIST_BUTTON_TITLE_MAX_LENGTH) || 'Select Option',
      sections,
    },
  };
  if (header) listPayload.header = header;
  if (footer) listPayload.footer = footer;
  return listPayload;
};

/**
 * Wraps an interactive payload into the complete Meta Graph API outbound message envelope,
 * sanitizing it to guarantee official Meta character and item-count limits.
 *
 * @param {string} to - Recipient phone number (e.g. "+2348012345678" or "2348012345678").
 * @param {object} interactivePayload - Payload produced by buildQuickReplyButtons or buildListMenu.
 * @param {object} [options] - Optional sanitizer options.
 * @returns {object} Complete WhatsApp outbound message payload.
 */
const buildInteractiveMessage = (to, interactivePayload, options = {}) => {
  if (!to || typeof to !== 'string') {
    throw new Error('Recipient "to" must be a non-empty phone string');
  }
  const sanitized = sanitizeInteractivePayload(interactivePayload, options);

  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: to.replace(/^\+/, ''),
    type: 'interactive',
    interactive: sanitized,
  };
};

/**
 * Parses and extracts callback payload from an inbound WhatsApp message.
 * Supports button_reply (Quick Reply) and list_reply (List Menu) on session
 * messages, and template quick-reply buttons (`type: 'button'`), which Meta
 * delivers as `{ type: 'button', button: { payload, text } }`.
 *
 * @param {object} message - Inbound message object from Meta webhook change.
 * @returns {{type: 'button_reply'|'list_reply'|'template_button', id: string, title: string, description?: string, payload: string}|null}
 */
const parseInteractiveInbound = (message) => {
  if (!message || typeof message !== 'object') return null;

  if (message.type === 'button') {
    const { button } = message;
    if (!button || typeof button !== 'object') return null;
    const payload = typeof button.payload === 'string' ? button.payload.trim() : '';
    const text = typeof button.text === 'string' ? button.text.trim() : '';
    const id = payload || text;
    if (!id) return null;
    return {
      type: 'template_button',
      id,
      title: text,
      payload: id,
    };
  }

  if (message.type !== 'interactive' || !message.interactive || typeof message.interactive !== 'object') {
    return null;
  }

  const { type, button_reply, list_reply } = message.interactive;

  if (type === 'button_reply' && button_reply && typeof button_reply === 'object') {
    const id = String(button_reply.id || '');
    const title = String(button_reply.title || '');
    return {
      type: 'button_reply',
      id,
      title,
      payload: id,
    };
  }

  if (type === 'list_reply' && list_reply && typeof list_reply === 'object') {
    const id = String(list_reply.id || '');
    const title = String(list_reply.title || '');
    const description = list_reply.description ? String(list_reply.description) : null;
    return {
      type: 'list_reply',
      id,
      title,
      description,
      payload: id,
    };
  }

  return null;
};

module.exports = {
  LIMITS,
  sanitizeInteractivePayload,
  buildQuickReplyButtons,
  buildPaymentConfirmationButtons,
  buildListMenu,
  buildCorridorSelectionMenu,
  buildInteractiveMessage,
  parseInteractiveInbound,
};
