// Central place for outbound links so the WhatsApp number / admin URL are set
// once (via env) and reused across the nav, hero, and CTAs.

// wa.me needs the number in international format as digits only. Accept the
// common ways operators write it ("+234 801 234 5678", "234-801-...") and
// treat anything else (unset, blank, letters) as "not configured".
export const normalizeWhatsAppNumber = (value) => {
  if (typeof value !== 'string') return '';
  const digits = value.trim().replace(/^\+/, '').replace(/[\s().-]/g, '');
  return /^\d{6,15}$/.test(digits) ? digits : '';
};

const WHATSAPP_NUMBER = normalizeWhatsAppNumber(import.meta.env.VITE_WHATSAPP_NUMBER);

// False when VITE_WHATSAPP_NUMBER is not set (as in apps/landing/.env.example).
// A bare wa.me link would then open WhatsApp with no SendAm chat at all, so
// CTAs check this and point somewhere that works instead.
export const isWhatsAppConfigured = WHATSAPP_NUMBER !== '';

// Where WhatsApp CTAs go, and what they say, while no number is configured.
export const WHATSAPP_FALLBACK_HREF = '#how-it-works';
export const WHATSAPP_COMING_SOON_LABEL = 'WhatsApp bot coming soon';

const ADMIN_FALLBACK_URL = 'http://localhost:3001';

// An env var that is unset, empty, or only whitespace means "not configured"
// (plain `||` would let a whitespace-only value through as a broken href).
export const normalizeAdminUrl = (value) =>
  value && value.trim() ? value.trim() : ADMIN_FALLBACK_URL;

export const ADMIN_URL = normalizeAdminUrl(import.meta.env.VITE_ADMIN_URL);
export const GITHUB_URL = 'https://github.com/Gozirimdev/SendAm';
export const STELLAR_URL = 'https://stellar.org';
export const STELLAR_STATUS_URL = 'https://status.stellar.org';

// Build a wa.me deep link that opens WhatsApp with a prefilled command.
// Without a configured number it falls back to wa.me/ (lets the user pick the
// chat). Components that render a primary CTA should check
// isWhatsAppConfigured first; see whatsappCta.
export const whatsappUrl = (message = 'create wallet') => {
  const base = WHATSAPP_NUMBER ? `https://wa.me/${WHATSAPP_NUMBER}` : 'https://wa.me/';
  return `${base}?text=${encodeURIComponent(message)}`;
};

// Everything a WhatsApp CTA needs to render. With a configured number it is
// the wa.me deep link (opened in a new tab); without one it is an in-page
// link to "How it works" with the coming-soon label.
export const whatsappCta = (message = 'create wallet', label = 'Start on WhatsApp') =>
  isWhatsAppConfigured
    ? { configured: true, href: whatsappUrl(message), label, external: true }
    : { configured: false, href: WHATSAPP_FALLBACK_HREF, label: WHATSAPP_COMING_SOON_LABEL, external: false };
