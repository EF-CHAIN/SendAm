// apps/chat-sim/src/api.js
import { API_BASE_URL } from './config';

/**
 * Custom error class for API communication issues.
 */
export class ApiError extends Error {
  constructor(message, status, correlationId) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.correlationId = correlationId;
  }
}

/**
 * Helper to process fetch responses and normalize errors.
 */
async function handleResponse(response) {
  if (!response.ok) {
    let correlationId;
    let errorMsg = `Network response error: ${response.status} ${response.statusText}`;
    try {
      const errorData = await response.json();
      if (errorData?.message) errorMsg = errorData.message;
      correlationId = errorData?.error?.correlationId ?? undefined;
    } catch {
      // Fallback if parsing JSON fails
    }
    throw new ApiError(errorMsg, response.status, correlationId);
  }
  return response.json();
}

/**
 * Sends a message from a simulated user identity to the assistant pipeline.
 * @param {string} phoneNumber - The sender's phone number identity (e.g., '+2348000000001')
 * @param {string} text - The command or message body text
 * @param {string} [name='Simulated User'] - Optional profile name for the user
 * @param {{ interactiveReplyId?: string, voice?: boolean }} [options] - `voice` sends
 *   `text` as a transcript to the voice pipeline
 * @returns {Promise<Array>} Replies from the bot: strings, or objects with an interactive payload
 */
export async function sendMessage(phoneNumber, text, name = 'Simulated User', options = {}) {
  const { interactiveReplyId, voice = false } = options;
  const body = voice ? { phoneNumber, transcript: text, name } : { phoneNumber, text, name };
  if (!voice && typeof interactiveReplyId === 'string' && interactiveReplyId.trim()) {
    body.interactiveReplyId = interactiveReplyId.trim();
  }

  try {
    const response = await fetch(`${API_BASE_URL}/api/sim/${voice ? 'voice' : 'message'}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data = await handleResponse(response);
    return data?.messages?.length ? data.messages : data?.replies || [];
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(`Failed to send message: ${error.message}`);
  }
}

/**
 * Fetches the conversation history and async pushes for a specific identity.
 * @param {string} phoneNumber - The user's phone number identity
 * @param {string} [since] - Optional ISO date string or message ID filter
 * @returns {Promise<Array>} Array of message objects { direction, text, createdAt }
 */
export async function fetchMessages(phoneNumber, since) {
  try {
    const cleanPhone = encodeURIComponent(phoneNumber);
    let url = `${API_BASE_URL}/api/sim/messages/${cleanPhone}`;
    
    if (since) {
      url += `?since=${encodeURIComponent(since)}`;
    }

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
      },
    });

    const data = await handleResponse(response);
    return data?.messages || [];
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(`Failed to fetch messages: ${error.message}`);
  }
}

/**
 * Fetches the latest real transfers for an identity (#1278), newest first.
 * @param {string} phoneNumber - The user's phone number identity
 * @returns {Promise<Array>} { id, receiptId, amount, asset, status, txHash, explorerUrl, createdAt, updatedAt }
 */
export async function fetchTransfers(phoneNumber) {
  try {
    const response = await fetch(`${API_BASE_URL}/api/sim/transfers/${encodeURIComponent(phoneNumber)}`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    });
    const data = await handleResponse(response);
    return Array.isArray(data?.transfers) ? data.transfers : [];
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(`Failed to fetch transfers: ${error.message}`);
  }
}

/**
 * Preset simulator personas for end-to-end two-party flow testing (#1187).
 */
export const PRESET_PERSONAS = Object.freeze([
  {
    id: 'sender',
    label: 'Sender',
    shortLabel: 'Sender',
    phoneNumber: '+2348000000001',
    registered: true,
  },
  {
    id: 'registered_recipient',
    label: 'Recipient',
    shortLabel: 'Recipient',
    phoneNumber: '+2348000000002',
    registered: true,
  },
  {
    id: 'unregistered_recipient',
    label: 'Unregistered Recipient',
    shortLabel: 'Unreg. Recip.',
    phoneNumber: '+2348000000003',
    registered: false,
  },
]);

export function getPersonaByPhone(phoneNumber, personas = PRESET_PERSONAS) {
  if (!phoneNumber) return null;
  return personas.find((p) => p.phoneNumber === phoneNumber) || null;
}

/**
 * Switch active simulator persona while preserving each persona's isolated
 * message history and disabled quick-reply map (#1187).
 */
export function switchPersonaThread({
  activePhone,
  targetPhone,
  currentMessages = [],
  currentDisabledReplies = {},
  threadsByPhone = {},
}) {
  if (!targetPhone || targetPhone === activePhone) {
    return {
      activePhone: activePhone || targetPhone || null,
      messages: [...currentMessages],
      disabledReplies: { ...currentDisabledReplies },
      threadsByPhone: { ...threadsByPhone },
      switched: false,
    };
  }

  const nextThreads = { ...threadsByPhone };
  if (activePhone) {
    nextThreads[activePhone] = {
      messages: [...currentMessages],
      disabledReplies: { ...currentDisabledReplies },
    };
  }

  const restored = nextThreads[targetPhone] || { messages: [], disabledReplies: {} };
  return {
    activePhone: targetPhone,
    messages: [...restored.messages],
    disabledReplies: { ...restored.disabledReplies },
    threadsByPhone: nextThreads,
    switched: true,
  };
}
