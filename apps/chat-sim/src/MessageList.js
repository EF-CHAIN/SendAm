import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import MessageCopyButton from './MessageCopyButton';
import { voiceService } from './engine/voiceService';
import { getQuoteCountdownState } from './paymentRequest';

/**
 * Widget state for assistive tech. React Native reads accessibilityState;
 * React Native Web 0.21 ignores it and only forwards aria-* props.
 */
export function a11yState(state) {
  const props = { accessibilityState: state };
  for (const [key, value] of Object.entries(state)) props[`aria-${key}`] = value;
  return props;
}

function VectorCheckmark({ color, size = 11 }) {
  return (
    <View
      style={{
        width: size * 0.38,
        height: size * 0.72,
        borderBottomWidth: 1.8,
        borderRightWidth: 1.8,
        borderColor: color,
        transform: [{ rotate: '45deg' }],
        marginRight: 1,
        marginBottom: 2,
      }}
    />
  );
}

function VectorDoubleCheckmark({ color, size = 11 }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', marginLeft: 2 }}>
      <VectorCheckmark color={color} size={size} />
      <View style={{ marginLeft: -2 }}>
        <VectorCheckmark color={color} size={size} />
      </View>
    </View>
  );
}

const WAVEFORM_BARS = [8, 14, 20, 12, 24, 18, 10, 22, 26, 16, 20, 14, 18, 10, 16, 12, 22, 14, 8];

function formatParsedIntentBadge(parsedIntent) {
  if (!parsedIntent) return null;
  if (typeof parsedIntent === 'string') return parsedIntent;
  const parts = [];
  if (parsedIntent.action) parts.push(String(parsedIntent.action).toUpperCase());
  if (parsedIntent.amount != null) {
    parts.push(`${parsedIntent.amount}${parsedIntent.currency ? ` ${parsedIntent.currency}` : ''}`);
  }
  if (parsedIntent.recipient) parts.push(`→ ${parsedIntent.recipient}`);
  return parts.length > 0 ? parts.join(' · ') : 'Parsed Intent';
}

function VoiceBubble({ item, isUser }) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);
  const totalDuration = item.duration || 3;
  const timerRef = useRef(null);
  const transcript = typeof item.transcript === 'string' && item.transcript.trim() ? item.transcript.trim() : null;
  const intentLabel = formatParsedIntentBadge(item.parsedIntent);

  useEffect(() => {
    if (isPlaying) {
      try {
        voiceService?.playSimulatedAudio?.(transcript, { rate: speed });
      } catch {
        // Gracefully ignore missing audio playback APIs in headless environments
      }
      const stepSeconds = 0.1 * speed;
      timerRef.current = setInterval(() => {
        setCurrentTime((prev) => {
          const next = prev + stepSeconds;
          if (next >= totalDuration) {
            setIsPlaying(false);
            return 0;
          }
          return next;
        });
      }, 100);
    } else {
      clearInterval(timerRef.current);
      try {
        voiceService?.stopSpeaking?.();
      } catch {
        // Ignore in headless environments
      }
    }
    return () => {
      clearInterval(timerRef.current);
      try {
        voiceService?.stopSpeaking?.();
      } catch {
        // Ignore in headless environments
      }
    };
  }, [isPlaying, speed, totalDuration, transcript]);

  function togglePlay() {
    setIsPlaying((prev) => !prev);
  }

  function cycleSpeed() {
    setSpeed((prev) => {
      if (prev === 1) return 1.5;
      if (prev === 1.5) return 2;
      return 1;
    });
  }

  function handleScrub(barIndex) {
    const fraction = barIndex / (WAVEFORM_BARS.length - 1);
    const newTime = Math.min(totalDuration, Math.max(0, fraction * totalDuration));
    setCurrentTime(newTime);
  }

  const progressFraction = Math.min(1, currentTime / totalDuration);

  function formatTime(sec) {
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${rem < 10 ? '0' : ''}${rem}`;
  }

  return (
    <View className="flex-col gap-1 w-64 py-1" testID={`voice-note-${item.id}`}>
      <View className="flex-row items-center gap-2">
        <Pressable
          testID="voice-play-button"
          accessibilityRole="button"
          accessibilityLabel={isPlaying ? 'Pause voice note' : 'Play voice note'}
          onPress={togglePlay}
          className={`w-9 h-9 rounded-full items-center justify-center ${isUser ? 'bg-white' : 'bg-green-600'}`}
        >
          <Text className={`text-xs font-bold ${isUser ? 'text-green-600' : 'text-white'}`}>
            {isPlaying ? '⏸' : '▶'}
          </Text>
        </Pressable>

        <View className="flex-1 flex-row items-center justify-between h-8 px-1" testID="waveform-scrubber">
          {WAVEFORM_BARS.map((height, idx) => {
            const barFraction = idx / (WAVEFORM_BARS.length - 1);
            const isPlayed = barFraction <= progressFraction;
            return (
              <Pressable
                key={idx}
                testID={`waveform-bar-${idx}`}
                accessibilityRole="button"
                accessibilityLabel={`Seek to ${formatTime(barFraction * totalDuration)}`}
                onPress={() => handleScrub(idx)}
                className="py-1 px-0.5 justify-center"
              >
                <View
                  style={{ height }}
                  className={`w-1 rounded-full ${
                    isPlayed
                      ? isUser ? 'bg-white' : 'bg-green-600'
                      : isUser ? 'bg-green-200' : 'bg-gray-400'
                  }`}
                />
              </Pressable>
            );
          })}
        </View>

        <Pressable
          testID="voice-speed-pill"
          accessibilityRole="button"
          accessibilityLabel={`Playback speed ${speed}x`}
          onPress={cycleSpeed}
          className={`px-2 py-1 rounded-full ${isUser ? 'bg-green-600 border border-white' : 'bg-gray-300'}`}
        >
          <Text className={`text-[10px] font-bold ${isUser ? 'text-white' : 'text-gray-800'}`}>
            {speed}x
          </Text>
        </Pressable>
      </View>

      <View className="flex-row justify-between items-center px-1">
        <Text className={`text-[10px] ${isUser ? 'text-green-100' : 'text-gray-600'}`} testID="voice-time-display">
          {formatTime(currentTime)} / {formatTime(totalDuration)}
        </Text>
        <Text className={`text-[10px] font-medium ${isUser ? 'text-green-100' : 'text-gray-500'}`}>
          WhatsApp Audio Note
        </Text>
      </View>

      {(transcript || intentLabel) && (
        <View className="mt-1 pt-1 border-t border-white/20">
          <View className="flex-row items-center justify-between gap-2 flex-wrap">
            {intentLabel && (
              <View
                testID="voice-intent-badge"
                className={`px-2 py-0.5 rounded-full ${isUser ? 'bg-green-700/70' : 'bg-emerald-100'}`}
              >
                <Text className={`text-[10px] font-semibold ${isUser ? 'text-white' : 'text-emerald-800'}`}>
                  {intentLabel}
                </Text>
              </View>
            )}
            {transcript && (
              <Pressable
                testID="voice-transcript-toggle"
                accessibilityRole="button"
                accessibilityLabel={transcriptExpanded ? 'Hide ASR transcript' : 'Show ASR transcript'}
                {...a11yState({ expanded: transcriptExpanded })}
                onPress={() => setTranscriptExpanded((prev) => !prev)}
                className="px-1.5 py-0.5 rounded"
              >
                <Text className={`text-[10px] font-semibold underline ${isUser ? 'text-green-100' : 'text-emerald-700'}`}>
                  {transcriptExpanded ? 'Hide transcript' : 'Transcript'}
                </Text>
              </Pressable>
            )}
          </View>
          {transcript && !transcriptExpanded && (
            <Text
              testID="voice-transcript"
              numberOfLines={1}
              className={`mt-1 text-[11px] italic ${isUser ? 'text-green-50' : 'text-gray-700'}`}
            >
              {transcript}
            </Text>
          )}
          {transcript && transcriptExpanded && (
            <View
              testID="voice-transcript-panel"
              className={`mt-1.5 p-2 rounded-lg ${isUser ? 'bg-green-600/60' : 'bg-white/80'}`}
            >
              <Text className={`text-[11px] leading-4 ${isUser ? 'text-white' : 'text-gray-800'}`}>
                {transcript}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

function VectorClock({ color, size = 10 }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        borderWidth: 1.2,
        borderColor: color,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 1,
      }}
    >
      <View
        style={{
          width: 1.2,
          height: size * 0.38,
          backgroundColor: color,
          position: 'absolute',
          top: 1.8,
        }}
      />
      <View
        style={{
          width: size * 0.3,
          height: 1.2,
          backgroundColor: color,
          position: 'absolute',
          right: 1.8,
          top: size * 0.44,
        }}
      />
    </View>
  );
}

const USER_META_COLOR = '#ebebebff';
const BOT_META_COLOR = '#6b7280';
const READ_RECEIPT_COLOR = '#4a75bfff'; // Solid WhatsApp Blue

function formatTime(timestamp) {
  if (!timestamp) return null;
  try {
    const date = new Date(timestamp);
    if (!isNaN(date.getTime())) {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
  } catch {
    // fallback
  }
  return String(timestamp);
}

function ReceiptStatus({ status }) {
  const scale = useRef(new Animated.Value(0.7)).current;
  const opacity = useRef(new Animated.Value(0.5)).current;

  useEffect(() => {
    let isMounted = true;
    async function runAnimation() {
      let reduceMotion = false;
      try {
        if (AccessibilityInfo?.isReduceMotionEnabled) {
          reduceMotion = await AccessibilityInfo.isReduceMotionEnabled();
        }
      } catch {
        // Fallback gracefully
      }

      if (!isMounted) return;

      if (reduceMotion) {
        scale.setValue(1);
        opacity.setValue(1);
        return;
      }

      scale.setValue(0.7);
      opacity.setValue(0.5);
      Animated.parallel([
        Animated.spring(scale, {
          toValue: 1,
          friction: 6,
          tension: 40,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 150,
          useNativeDriver: true,
        }),
      ]).start();
    }

    runAnimation();
    return () => {
      isMounted = false;
    };
  }, [status, scale, opacity]);

  const normalColor = USER_META_COLOR;
  const readColor = READ_RECEIPT_COLOR;
  let content = null;

  switch (status) {
    case 'pending':
      content = (
        <View testID="status-pending" style={{ marginLeft: 2 }}>
          <VectorClock color={normalColor} />
        </View>
      );
      break;
    case 'sent':
      content = (
        <View testID="status-sent" style={{ marginLeft: 2 }}>
          <VectorCheckmark color={normalColor} />
        </View>
      );
      break;
    case 'delivered':
      content = (
        <View testID="status-delivered">
          <VectorDoubleCheckmark color={normalColor} />
        </View>
      );
      break;
    case 'read':
      content = (
        <View testID="status-read">
          <VectorDoubleCheckmark color={readColor} />
        </View>
      );
      break;
    case 'failed':
      content = (
        <View
          testID="status-failed"
          accessibilityLabel="Not sent"
          className="w-4 h-4 rounded-full bg-red-700 items-center justify-center"
          style={{ marginLeft: 2 }}
        >
          <Text className="text-[10px] font-bold text-white">!</Text>
        </View>
      );
      break;
    default:
      return null;
  }

  return (
    <Animated.View
      style={{
        transform: [{ scale }],
        opacity,
        flexDirection: 'row',
        alignItems: 'center',
      }}
    >
      {content}
    </Animated.View>
  );
}

/** Why a user message was not sent, with a way to resend it. */
function SendFailure({ item, onRetry, disabled, darkMode }) {
  const { message, correlationId } = item.sendError;
  return (
    <View testID="send-failure" className="self-end items-end max-w-[80%]">
      <View accessibilityRole="alert">
        <Text className="text-xs text-right" style={{ color: darkMode ? '#fca5a5' : '#b91c1c' }}>
          {message}
        </Text>
        {correlationId ? (
          <Text selectable className="text-[10px] text-right" style={{ color: darkMode ? '#d1d7db' : '#4b5563' }}>
            {`Correlation ID: ${correlationId}`}
          </Text>
        ) : null}
      </View>
      <Pressable
        testID="retry-button"
        accessibilityRole="button"
        accessibilityLabel="Retry sending message"
        disabled={disabled}
        onPress={() => onRetry?.(item)}
        className={`mt-1 rounded-full border border-red-700 bg-white px-3 py-1 ${disabled ? 'opacity-50' : 'active:opacity-70'}`}
      >
        <Text className="text-xs font-semibold text-red-700">Retry</Text>
      </Pressable>
    </View>
  );
}

const SWIPE_REPLY_THRESHOLD = 56;
const MAX_SWIPE_DISTANCE = 96;

// ── In-chat search (#786) ─────────────────────────────────────────────────────

/** Ids of the messages whose text contains `query`, in message order. */
export function findMessageMatches(messages, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return [];
  return (messages || [])
    .filter((m) => String(m.text || '').toLowerCase().includes(needle))
    .map((m) => m.id);
}

/**
 * Split `text` into segments for highlight rendering: `{ text, match }` parts
 * in order, where `match: true` marks a case-insensitive occurrence of `query`.
 */
export function splitForHighlight(text, query) {
  const source = String(text || '');
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return [{ text: source, match: false }];
  const lower = source.toLowerCase();
  const parts = [];
  let i = 0;
  for (;;) {
    const at = lower.indexOf(needle, i);
    if (at === -1) {
      if (i < source.length) parts.push({ text: source.slice(i), match: false });
      break;
    }
    if (at > i) parts.push({ text: source.slice(i, at), match: false });
    parts.push({ text: source.slice(at, at + needle.length), match: true });
    i = at + needle.length;
  }
  return parts.length > 0 ? parts : [{ text: source, match: false }];
}

/** Bubble text with search matches highlighted in yellow. */
function MessageText({ item, isUser, searchQuery, isActiveMatch, darkMode = false, label }) {
  const base = isUser ? 'text-white' : 'text-gray-900';
  const baseStyle = {
    flexShrink: 1,
    minWidth: 0,
    paddingTop: 12,
    ...(darkMode ? { color: '#e9edef' } : null),
  };
  const segments = splitForHighlight(item.text, searchQuery);
  if (!searchQuery || segments.every((s) => !s.match)) {
    return (
      <Text style={baseStyle} className={base} accessibilityLabel={label}>
        {item.text}
      </Text>
    );
  }
  return (
    <Text style={baseStyle} className={base} accessibilityLabel={label} testID={`highlighted-text-${item.id}`}>
      {segments.map((segment, idx) =>
        segment.match ? (
          <Text
            key={idx}
            testID={isActiveMatch ? 'match-active' : 'match'}
            style={{
              backgroundColor: isActiveMatch ? '#facc15' : '#fde047',
              color: '#111827',
            }}
          >
            {segment.text}
          </Text>
        ) : (
          <Text key={idx}>{segment.text}</Text>
        ),
      )}
    </Text>
  );
}

/**
 * Normalize a WhatsApp interactive list message out of a bot message, or
 * return null when the message isn't one.
 *
 * Accepted shapes, in order:
 *   - `message.interactive` — the WhatsApp Cloud API payload:
 *     `{ type: 'list', body: { text }, action: { button, sections } }`
 *   - `message.listMessage` — the same thing minus the Cloud API nesting:
 *     `{ body, buttonLabel, sections }`
 *   - `message.text` that *is* one of the above as a JSON string. The sim
 *     pipeline only carries reply strings (see sim.controller.js), so this is
 *     how a list message actually travels through the simulator today.
 *
 * The result is `{ body, buttonLabel, sections: [{ id, title, rows }] }` with
 * every row shaped `{ id, title, description }`. Sections without usable rows
 * are dropped; a list with no rows left is not a list message.
 */
export function parseListMessage(message) {
  if (!message || message.sender !== 'bot') return null;

  let source = null;
  if (message.interactive && typeof message.interactive === 'object') {
    source = message.interactive;
  } else if (message.listMessage && typeof message.listMessage === 'object') {
    source = { type: 'list', ...message.listMessage };
  } else {
    const text = String(message.text || '').trim();
    if (text.startsWith('{') && text.includes('sections')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          source = parsed.interactive && typeof parsed.interactive === 'object'
            ? parsed.interactive
            : parsed;
        }
      } catch {
        return null;
      }
    }
  }
  if (!source || (source.type && source.type !== 'list')) return null;

  const action = source.action && typeof source.action === 'object' ? source.action : source;
  const rawSections = Array.isArray(action.sections) ? action.sections : [];
  const sections = rawSections
    .map((section, sectionIndex) => ({
      id: `section-${sectionIndex}`,
      title: typeof section?.title === 'string' ? section.title : '',
      rows: (Array.isArray(section?.rows) ? section.rows : [])
        .map((row, rowIndex) => ({
          id: String(row?.id || `row-${sectionIndex}-${rowIndex}`),
          title: typeof row?.title === 'string' ? row.title : '',
          description: typeof row?.description === 'string' ? row.description : '',
        }))
        .filter((row) => row.title),
    }))
    .filter((section) => section.rows.length > 0);
  if (sections.length === 0) return null;

  const bodyText =
    typeof source.body === 'string' ? source.body : source.body?.text;
  return {
    body: typeof bodyText === 'string' ? bodyText : '',
    buttonLabel:
      (typeof action.button === 'string' && action.button) ||
      (typeof source.buttonLabel === 'string' && source.buttonLabel) ||
      'Menu',
    sections,
  };
}

export function parseQuickReplies(message) {
  if (!message || message.sender !== 'bot') return [];
  if (
    message.interactive &&
    typeof message.interactive === 'object' &&
    message.interactive.type === 'button' &&
    Array.isArray(message.interactive.action?.buttons) &&
    message.interactive.action.buttons.length > 0
  ) {
    return message.interactive.action.buttons
      .map((btn, i) => {
        const reply = btn?.reply || btn;
        const label = reply?.title || reply?.label || reply?.text;
        const payload = reply?.id || reply?.payload || label;
        if (!label) return null;
        return { id: reply?.id || `btn-${i}`, label: String(label), payload: String(payload) };
      })
      .filter(Boolean);
  }
  if (Array.isArray(message.quickReplies) && message.quickReplies.length > 0) {
    return message.quickReplies.map((r, i) => {
      if (typeof r === 'string') return { id: `qr-${i}`, label: r, payload: r };
      return {
        id: r.id || `qr-${i}`,
        label: r.label || r.text || String(r),
        payload: r.payload || r.text || r.label || String(r),
      };
    });
  }
  if (Array.isArray(message.options) && message.options.length > 0) {
    return message.options.map((opt, i) => {
      if (typeof opt === 'string') return { id: `opt-${i}`, label: opt, payload: opt };
      return {
        id: opt.id || `opt-${i}`,
        label: opt.label || opt.text || String(opt),
        payload: opt.payload || opt.text || opt.label || String(opt),
      };
    });
  }
  const text = String(message.text || '');
  const replies = [];

  // Match numbered/listed options, e.g. "1: Check Balance", "2. Send Money", "1) Check Balance", "[1] Check Balance"
  const optionRegex = /(?:^|\n)\s*(?:\[?(\d+)\]?[\.:\)\-]\s+([^\n\r]+))/g;
  let match;
  while ((match = optionRegex.exec(text)) !== null) {
    const rawNum = match[1];
    const rawLabel = match[2].trim();
    replies.push({
      id: `num-${rawNum}`,
      label: `${rawNum}: ${rawLabel}`,
      payload: `${rawNum}: ${rawLabel}`,
    });
  }

  // Also check for yes/no confirmation prompts, e.g. Reply "YES" to confirm, or "NO" to cancel.
  if (replies.length === 0) {
    const yesNoMatch = text.match(/reply\s+["']?(yes)["']?\s+to\s+confirm(?:ing)?(?:,\s*or\s*["']?(no)["']?\s+to\s+cancel)?/i);
    if (yesNoMatch) {
      replies.push({ id: 'opt-yes', label: 'YES', payload: 'YES' });
      if (yesNoMatch[2] || /cancel/i.test(text)) {
        replies.push({ id: 'opt-no', label: 'NO', payload: 'NO' });
      }
    }
  }

  return replies;
}

const STATUS_LABELS = {
  pending: 'sending', sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed to send',
};

/** Spoken form of a message, e.g. "You, 10:42: balance, delivered". */
export function messageLabel(message) {
  const isUser = message.sender === 'user';
  const time = formatTime(message.timestamp ?? message.createdAt);
  const list = isUser ? null : parseListMessage(message);
  const { attachment } = message;
  const body = [
    attachment && `${attachment.type === 'photo' ? 'Photo' : 'Document'} ${attachment.name || ''}`.trim(),
    list ? list.body || 'Choose an option' : message.text,
  ].filter(Boolean).join(', ');
  const status = isUser ? STATUS_LABELS[message.status] : null;
  return `${isUser ? 'You' : 'SendAm'}${time ? `, ${time}` : ''}: ${body}${status ? `, ${status}` : ''}`;
}

/** The single polite live region that reads out new bot messages. */
export function MessageAnnouncer({ messages }) {
  const seen = useRef(messages.length);
  const [announcement, setAnnouncement] = useState({ text: '', count: 0 });

  useEffect(() => {
    // Polling can swap a message's id, but the list only ever grows at the
    // end, so length is what tells new messages apart.
    const added = messages.slice(seen.current);
    seen.current = messages.length;
    // Skip bot messages the user already answered: a restored history should
    // not be read out in full.
    const lastUser = added.map((m) => m.sender).lastIndexOf('user');
    const text = added.slice(lastUser + 1).map(messageLabel).join('\n');
    if (!text) return;
    setAnnouncement((prev) => ({ text, count: prev.count + 1 }));
    // iOS has no live regions.
    if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(text);
  }, [messages]);

  return (
    <Text
      testID="message-live-region"
      accessibilityLiveRegion="polite"
      style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0.01 }}
    >
      {/* The trailing space makes a repeated reply a change worth announcing */}
      {announcement.text + (announcement.count % 2 ? '' : '\u00A0')}
    </Text>
  );
}

function pointFromEvent(event) {
  const touch = event?.nativeEvent?.touches?.[0] ?? event?.nativeEvent ?? {};
  return {
    x: touch.pageX ?? touch.locationX ?? 0,
    y: touch.pageY ?? touch.locationY ?? 0,
  };
}

// A message bubble that can be dragged horizontally to the right to quote it.
// Swiping reveals a reply arrow; releasing past the threshold notifies the
// parent and springs the bubble back into place.
function SwipeableBubble({
  item,
  isUser,
  onReply,
  darkMode = false,
  searchQuery = '',
  isActiveMatch = false,
  hoverOnly = false,
}) {
  const isVoice = item.type === 'voice' || item.isVoice;
  const [hovered, setHovered] = useState(false);
  const translateX = useRef(new Animated.Value(0)).current;
  const startX = useRef(0);
  const startY = useRef(0);
  const distance = useRef(0);
  const [swiping, setSwiping] = useState(false);
  const iconOpacity = translateX.interpolate({
    inputRange: [0, 24, SWIPE_REPLY_THRESHOLD],
    outputRange: [0, 0.45, 1],
    extrapolate: 'clamp',
  });

  useEffect(() => () => translateX.stopAnimation(), [translateX]);

  const resetBubble = () => {
    distance.current = 0;
    setSwiping(false);
    Animated.spring(translateX, {
      toValue: 0,
      speed: 20,
      bounciness: 4,
      useNativeDriver: false,
    }).start();
  };

  const handleTouchStart = (event) => {
    const point = pointFromEvent(event);
    startX.current = point.x;
    startY.current = point.y;
    distance.current = 0;
  };

  const handleMoveShouldSetResponder = (event) => {
    const point = pointFromEvent(event);
    const dx = point.x - startX.current;
    const dy = point.y - startY.current;
    // Only claim the gesture for a rightward swipe that is clearly horizontal.
    return dx > 8 && Math.abs(dx) > Math.abs(dy) * 1.5;
  };

  const handleResponderMove = (event) => {
    const point = pointFromEvent(event);
    const dx = Math.max(0, Math.min(point.x - startX.current, MAX_SWIPE_DISTANCE));
    distance.current = dx;
    translateX.setValue(dx);
    setSwiping(dx > 0);
  };

  const handleResponderRelease = () => {
    if (distance.current >= SWIPE_REPLY_THRESHOLD) {
      onReply?.(item);
    }
    resetBubble();
  };

  const label = messageLabel(item);
  const hasMeta = Boolean(item.timestamp || (isUser && item.status));

  return (
    <View className={`relative ${isUser ? 'self-end' : 'self-start'} ${isVoice ? 'max-w-[85%]' : 'max-w-[80%]'}`}>
      <Animated.View
        testID={`swipe-row-${item.id}`}
        style={{ transform: [{ translateX }] }}
        onTouchStart={handleTouchStart}
        onStartShouldSetResponderCapture={(event) => {
          // Capture the origin for mouse as well as touch before a child copy
          // button takes the responder. Recording it must not claim the press.
          handleTouchStart(event);
          return false;
        }}
        onStartShouldSetResponder={() => false}
        onMoveShouldSetResponder={handleMoveShouldSetResponder}
        onResponderMove={handleResponderMove}
        onResponderRelease={handleResponderRelease}
        onResponderTerminate={resetBubble}
        onResponderTerminationRequest={() => false}
      >
        <View
          testID={`bubble-${item.sender}`}
          role="group"
          accessibilityLabel={label}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          className={
            isUser
              ? 'bg-green-500 rounded-2xl px-3 py-2'
              : 'bg-gray-200 rounded-2xl px-3 py-2'
          }
          style={darkMode ? { backgroundColor: isUser ? '#005c4b' : '#202c33' } : undefined}
        >
          {item.replyTo && (
            <View className="mb-1 border-l-2 border-emerald-300 pl-2">
              <Text className="text-[11px] font-semibold text-emerald-700">
                {item.replyTo.sender === 'user' ? 'You' : 'SendAm'}
              </Text>
              <Text className="text-[11px] text-gray-600" numberOfLines={1}>
                {item.replyTo.text}
              </Text>
            </View>
          )}
          {item.attachment && (
            <View testID="media-card" className="mb-2 rounded-lg overflow-hidden bg-black/10 p-1">
              {item.attachment.type === 'photo' && item.attachment.uri ? (
                <View testID="media-photo-container" className="rounded overflow-hidden">
                  {/* Thumbnail preview */}
                  <img
                    src={item.attachment.uri}
                    alt={item.attachment.name || 'Photo attachment'}
                    draggable={false}
                    style={{ width: '100%', maxHeight: 200, objectFit: 'cover', borderRadius: 8 }}
                  />
                </View>
              ) : (
                <View testID="media-doc-container" className="flex-row items-center gap-2 p-2 bg-white/20 rounded">
                  <Text className="text-xl">📄</Text>
                  <View className="flex-1">
                    <Text
                      numberOfLines={1}
                      className={`text-xs font-semibold ${isUser ? 'text-white' : 'text-gray-900'}`}
                    >
                      {item.attachment.name || 'Document'}
                    </Text>
                    {item.attachment.size ? (
                      <Text className={`text-[10px] ${isUser ? 'text-white/80' : 'text-gray-600'}`}>
                        {item.attachment.size}
                      </Text>
                    ) : null}
                  </View>
                </View>
              )}
            </View>
          )}
          {isVoice ? (
            <VoiceBubble item={item} isUser={isUser} />
          ) : (
            Boolean(item.text) && (
              <View className="flex-row items-start gap-2">
                <MessageText
                  item={item}
                  isUser={isUser}
                  darkMode={darkMode}
                  searchQuery={searchQuery}
                  isActiveMatch={isActiveMatch}
                  // iOS reads the text, not the label of the bubble around it
                  label={Platform.OS === 'ios' ? label : undefined}
                />
                <MessageCopyButton text={item.text} isUser={isUser} visible={!hoverOnly || hovered} />
              </View>
            )
          )}
          {hasMeta && (
            <View className="flex-row items-center justify-end gap-1 mt-1">
              {item.timestamp ? (
                <Text
                  style={{
                    fontSize: 10,
                    color: isUser ? USER_META_COLOR : BOT_META_COLOR,
                  }}
                >
                  {formatTime(item.timestamp)}
                </Text>
              ) : null}
              {isUser && item.status ? <ReceiptStatus status={item.status} /> : null}
            </View>
          )}
        </View>
      </Animated.View>
      {swiping && (
        <Animated.View
          testID={`reply-icon-${item.id}`}
          pointerEvents="none"
          className="h-8 w-8 items-center justify-center rounded-full bg-emerald-100"
          style={{
            position: 'absolute',
            left: 8,
            top: '50%',
            marginTop: -16,
            opacity: iconOpacity,
          }}
        >
          <Text className="text-base font-bold text-emerald-700">↩</Text>
        </Animated.View>
      )}
    </View>
  );
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Parses a message timestamp (ISO string or epoch ms). Returns null if unusable. */
function messageDate(message) {
  const raw = message?.timestamp ?? message?.createdAt;
  if (raw === undefined || raw === null || raw === '') return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Local calendar-day key, e.g. "2026-9-14" (month is zero-based; only used for equality). */
function dayKey(date) {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/**
 * Label for a date separator pill: "Today", "Yesterday", or a full date such as
 * "October 14, 2026". Compares local calendar days, not 24h windows.
 */
export function formatDateHeader(date, now = new Date()) {
  if (dayKey(date) === dayKey(now)) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(date) === dayKey(yesterday)) return 'Yesterday';
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/**
 * Flattens messages into rows, inserting a date row before the first message of
 * each calendar day. Messages without a valid timestamp never start a new day and
 * get no header of their own.
 */
export function buildRows(messages, now = new Date()) {
  const rows = [];
  let lastKey = null;
  for (const message of messages) {
    const date = messageDate(message);
    if (date) {
      const key = dayKey(date);
      if (key !== lastKey) {
        rows.push({ type: 'date', id: `date-${key}`, label: formatDateHeader(date, now) });
        lastKey = key;
      }
    }
    rows.push({ type: 'message', id: message.id, message });
  }
  return rows;
}

export function parseQuotePreview(message) {
  if (!message || message.sender !== 'bot') return null;
  if (message.quotePreview && typeof message.quotePreview === 'object') {
    return message.quotePreview;
  }
  return null;
}

function QuotePreviewCard({ item, quote, onConfirm, disabled, darkMode, now }) {
  const [tickNow, setTickNow] = useState(() => (now instanceof Date ? now.getTime() : Date.now()));
  const countdown = getQuoteCountdownState(quote, tickNow);

  useEffect(() => {
    if (countdown.expired) return undefined;
    const timer = setInterval(() => {
      setTickNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [countdown.expired, quote.expiresAtMs]);

  const confirmDisabled = disabled || countdown.confirmDisabled;

  return (
    <View
      testID={`quote-preview-card-${item.id}`}
      className={`self-start rounded-2xl border px-3.5 py-2.5 max-w-[85%] gap-1.5 ${
        darkMode ? 'bg-slate-800 border-slate-700' : 'bg-white border-emerald-200 shadow-sm'
      }`}
    >
      <View className="flex-row items-center justify-between gap-2">
        <Text className={`text-xs font-bold uppercase tracking-wide ${darkMode ? 'text-emerald-300' : 'text-emerald-700'}`}>
          Quote Preview
        </Text>
        <Text
          testID={`quote-countdown-${item.id}`}
          className={`text-xs font-semibold ${countdown.expired ? 'text-red-600' : 'text-amber-600'}`}
        >
          {countdown.label}
        </Text>
      </View>
      <View className="gap-0.5">
        <Text className={`text-sm font-semibold ${darkMode ? 'text-slate-100' : 'text-gray-900'}`}>
          Send: {quote.sendAmount} {quote.sendAsset}
        </Text>
        <Text className={`text-xs ${darkMode ? 'text-slate-300' : 'text-gray-600'}`}>
          FX Rate: 1 {quote.sendAsset} = {quote.fxRate} {quote.targetCurrency}
        </Text>
        <Text className={`text-xs ${darkMode ? 'text-slate-300' : 'text-gray-600'}`}>
          Fee: {quote.fee} {quote.sendAsset} · Est. Delivery: {quote.estimatedDelivery}
        </Text>
        <Text className={`text-xs font-semibold ${darkMode ? 'text-emerald-300' : 'text-emerald-800'}`}>
          Recipient Gets: {quote.receiveAmount} {quote.targetCurrency}
        </Text>
      </View>
      <Pressable
        testID={`quote-confirm-button-${item.id}`}
        accessibilityRole="button"
        disabled={confirmDisabled}
        onPress={() => onConfirm && onConfirm('Confirm', item.id)}
        className={`mt-1 rounded-xl py-1.5 items-center ${
          confirmDisabled ? 'bg-gray-300 opacity-60' : 'bg-emerald-600 active:opacity-80'
        }`}
      >
        <Text className={`text-xs font-semibold ${confirmDisabled ? 'text-gray-600' : 'text-white'}`}>
          {countdown.expired ? 'Quote Expired' : 'Confirm'}
        </Text>
      </Pressable>
    </View>
  );
}

export default function MessageList({
  messages,
  onQuickReply,
  onOpenList,
  disabledReplies = {},
  sending = false,
  onReply,
  onRetry,
  now,
  darkMode = false,
  searchQuery = '',
  activeMatchId = null,
}) {
  const [hoverOnly, setHoverOnly] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(hover: hover) and (pointer: fine)');
    const update = () => setHoverOnly(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const scrollRef = useRef(null);
  const rowPositionsRef = useRef({});

  // Jump navigation (#786): when the active match changes, scroll its bubble
  // into view using the row offsets recorded by onLayout. Best-effort — in
  // environments where layout never fires (tests), this is simply a no-op.
  useEffect(() => {
    if (!activeMatchId) return;
    const y = rowPositionsRef.current[activeMatchId];
    if (typeof y === 'number' && scrollRef.current?.scrollTo) {
      scrollRef.current.scrollTo({ y: Math.max(y - 80, 0), animated: true });
    }
  }, [activeMatchId]);

  const rows = buildRows(messages, now);
  const stickyHeaderIndices = rows.reduce((acc, row, i) => (row.type === 'date' ? [...acc, i] : acc), []);

  return (
    <ScrollView
      ref={scrollRef}
      contentContainerClassName="px-3 py-2 gap-2"
      stickyHeaderIndices={stickyHeaderIndices}
    >
      {rows.map((row) => {
        if (row.type === 'date') {
          return (
            <View key={row.id} testID="date-header" className="items-center py-1">
              <View className="bg-white/90 rounded-full px-3 py-1 shadow-sm border border-gray-200">
                <Text className="text-xs font-medium text-gray-600">{row.label}</Text>
              </View>
            </View>
          );
        }
        const item = row.message;
        const isUser = item.sender === 'user';
        const listMessage = !isUser ? parseListMessage(item) : null;
        const quotePreview = !isUser && !listMessage ? parseQuotePreview(item) : null;
        // A list message's text is its payload, not a menu to regex-scan.
        const quickReplies = !isUser && !listMessage && !quotePreview ? parseQuickReplies(item) : [];
        const isMsgDisabled = Boolean(disabledReplies[item.id]) || sending;
        const isActiveMatch = activeMatchId === item.id;

        const bubbleStyle = darkMode
          ? {
              backgroundColor: isUser ? '#005c4b' : '#202c33',
            }
          : undefined;

        return (
          <View
            key={item.id}
            className="gap-1.5"
            testID={isActiveMatch ? `active-match-row-${item.id}` : undefined}
            onLayout={(e) => {
              rowPositionsRef.current[item.id] = e.nativeEvent.layout.y;
            }}
          >
            {listMessage ? (
              <View
                testID={`bubble-${item.sender}`}
                role="group"
                accessibilityLabel={messageLabel(item)}
                style={bubbleStyle}
                className="self-start bg-gray-200 rounded-2xl px-3 py-2 max-w-[80%]"
              >
                <View className="gap-1.5">
                  <Text
                    style={darkMode ? { color: '#e9edef' } : undefined}
                    className="text-gray-900"
                  >
                    {listMessage.body || 'Choose an option'}
                  </Text>
                  <View className="border-t border-gray-300" />
                  <Pressable
                    testID={`list-message-button-${item.id}`}
                    accessibilityRole="button"
                    disabled={isMsgDisabled}
                    onPress={() => onOpenList && onOpenList(listMessage, item.id)}
                    className={`flex-row items-center justify-center gap-1.5 py-1 ${
                      isMsgDisabled ? 'opacity-50' : 'active:opacity-70'
                    }`}
                  >
                    <Text className="text-sm font-semibold text-sky-600">
                      ☰ {listMessage.buttonLabel}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : quotePreview ? (
              <QuotePreviewCard
                item={item}
                quote={quotePreview}
                onConfirm={onQuickReply}
                disabled={isMsgDisabled}
                darkMode={darkMode}
                now={now}
              />
            ) : (
              <SwipeableBubble
                item={item}
                isUser={isUser}
                onReply={onReply}
                darkMode={darkMode}
                searchQuery={searchQuery}
                isActiveMatch={isActiveMatch}
                hoverOnly={hoverOnly}
              />
            )}
            {item.status === 'failed' && item.sendError ? (
              <SendFailure item={item} onRetry={onRetry} disabled={sending} darkMode={darkMode} />
            ) : null}

            {/* WhatsApp interactive quick-reply pill buttons */}
            {quickReplies.length > 0 && (
              <View
                testID="quick-replies-container"
                className="flex-row flex-wrap gap-2 mt-1 self-start max-w-[90%]"
              >
                {quickReplies.map((reply, idx) => {
                  const isSelected = disabledReplies[item.id] === reply.payload;
                  return (
                    <Pressable
                      key={reply.id || idx}
                      testID={`quick-reply-${idx}`}
                      accessibilityRole="button"
                      disabled={isMsgDisabled}
                      onPress={() => onQuickReply && onQuickReply(reply.payload, item.id)}
                      style={
                        darkMode && !isMsgDisabled
                          ? { backgroundColor: '#202c33', borderColor: '#00a884' }
                          : undefined
                      }
                      className={`px-3 py-1.5 rounded-full border shadow-sm ${
                        isMsgDisabled
                          ? isSelected
                            ? 'bg-emerald-600 border-emerald-700 opacity-90'
                            : 'bg-gray-100 border-gray-300 opacity-50'
                          : 'bg-emerald-50 border-emerald-500 active:bg-emerald-100'
                      }`}
                    >
                      <Text
                        style={darkMode && !isMsgDisabled ? { color: '#00a884' } : undefined}
                        className={`text-xs font-semibold ${
                          isMsgDisabled
                            ? isSelected
                              ? 'text-white'
                              : 'text-gray-400'
                            : 'text-emerald-700'
                        }`}
                      >
                        {reply.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        );
      })}
    </ScrollView>
  );
}
