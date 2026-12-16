/**
 * Localized Message Catalog for SendAm
 *
 * Structure & Conventions:
 * - The `catalog` object organizes translation strings hierarchically by locale code (e.g., `en`, `fr`, `es`).
 * - Message keys are snake_case identifiers representing specific UI/notification messages or prompt templates.
 * - Dynamic interpolation placeholders follow `{paramName}` syntax and are replaced at runtime by `t(key, params, locale)`.
 *
 * Contributing / Adding a New Key or Locale:
 * 1. Adding a new key:
 *    - Add the new key to `catalog.en` first (the canonical reference dictionary).
 *    - Provide localized translations under each supported locale (`catalog.fr`, `catalog.es`, etc.).
 * 2. Adding a new locale:
 *    - Add the new ISO-639-1 code (e.g., `pt`, `sw`) to `SUPPORTED_LOCALES`.
 *    - Add a corresponding locale dictionary object under `catalog` containing all catalog keys.
 *
 * Fallback & Missing Key Behavior:
 * - If an unsupported or invalid locale is requested, `t()` defaults to `'en'`.
 * - If a specific message key is missing in the target locale dictionary, `t()` falls back to `catalog.en[key]`.
 * - If the key is not defined in `catalog.en` either, `t()` falls back to returning the raw `key` string.
 */

const catalog = {
  en: {
    welcome_help: 'SendAm can help with send money, receive money, balance, contacts, transaction history, and receipts.',
    balances_header: 'Your SendAm balances:\n{lines}',
    balance_spendable: '{amount} available to send',
    receive_header: 'Share one of these to receive money on SendAm:\n{lines}',
    history_empty: 'No transactions yet.',
    high_risk_warning: '\u26a0\ufe0f HIGH-RISK RECIPIENT DETECTED\nYou have never sent money to this address before:\nFingerprint: {fingerprint}\n\nDo you trust this recipient? Reply "YES" to confirm, or "NO" to cancel.',
    payment_confirm: 'Please confirm this payment:\nAmount: {amount} {asset}\nTo: {label}{memoLine}\n{quoteLine}Reply with your PIN to send, or "no" to cancel.',
    payment_confirm_high_risk: 'Recipient confirmed.\nPlease confirm this payment:\nAmount: {amount} {asset}\nTo: [Recipient {fingerprint}]\n{memoLine}{quoteLine}Reply with your PIN to send, or "no" to cancel.',
    payment_cancelled: 'Payment cancelled.',
    payment_expired: 'That payment request expired. Please start again.',
    invalid_high_risk_reply: 'Invalid reply. Please reply "YES" to confirm the high-risk recipient, or "NO" to cancel.',
    pin_failed: 'PIN verification failed. Please try again or reply "no" to cancel.',
    already_processed: 'That payment was already processed or cancelled.',
    payment_success: 'Payment {status}. Receipt: {receiptId}',
    payment_fee: 'Fee: {amount}',
    opt_out_success: 'You have unsubscribed from promotional messages. Reply START anytime to opt back in.',
    opt_in_success: 'You have opted in to receive SendAm messages and updates. Reply STOP to opt out.',
    opted_out_blocked: 'This promotional message was blocked because you are currently opted out. Reply START to receive updates.',
    lang_updated: 'Language updated to {language}.',
    lang_unsupported: 'Unsupported language. Supported languages: {languages}.',
    window_expired_error: 'Meta customer service window expired (24h). Approved template required.',
    template_missing_error: 'Template delivery failed or template is missing/rejected.',
    invalid_destination: '"{label}" isn\'t a saved contact or a valid Stellar address. Save it first, or send to a valid address directly.',
    fallback_menu: 'I can help you send money, check balance, receive money, or show receipts.',
  },
  fr: {
    welcome_help: 'SendAm peut vous aider \u00e0 envoyer de l\'argent, recevoir de l\'argent, consulter votre solde, vos contacts, l\'historique des transactions et vos re\u00e7us.',
    balances_header: 'Vos soldes SendAm :\n{lines}',
    balance_spendable: '{amount} disponible pour envoi',
    receive_header: 'Partagez l\'une de ces adresses pour recevoir de l\'argent sur SendAm :\n{lines}',
    history_empty: 'Aucune transaction pour le moment.',
    high_risk_warning: '\u26a0\ufe0f DESTINATAIRE \u00c0 HAUT RISQUE D\u00c9TECT\u00c9\nVous n\'avez jamais envoy\u00e9 d\'argent \u00e0 cette adresse auparavant :\nEmpreinte : {fingerprint}\n\nFaites-vous confiance \u00e0 ce destinataire ? R\u00e9pondez "OUI" pour confirmer, ou "NON" pour annuler.',
    payment_confirm: 'Veuillez confirmer ce paiement :\nMontant : {amount} {asset}\n\u00c0 : {label}{memoLine}\n{quoteLine}R\u00e9pondez avec votre code PIN pour envoyer, ou "non" pour annuler.',
    payment_confirm_high_risk: 'Destinataire confirm\u00e9.\nVeuillez confirmer ce paiement :\nMontant : {amount} {asset}\n\u00c0 : [Destinataire {fingerprint}]\n{memoLine}{quoteLine}R\u00e9pondez avec votre code PIN pour envoyer, ou "non" pour annuler.',
    payment_cancelled: 'Paiement annul\u00e9.',
    payment_expired: 'Cette demande de paiement a expir\u00e9. Veuillez recommencer.',
    invalid_high_risk_reply: 'R\u00e9ponse non valide. Veuillez r\u00e9pondre par "OUI" pour confirmer le destinataire \u00e0 haut risque, ou "NON" pour annuler.',
    pin_failed: '\u00c9chec de v\u00e9rification du code PIN. Veuillez r\u00e9essayer ou r\u00e9pondre "non" pour annuler.',
    already_processed: 'Ce paiement a d\u00e9j\u00e0 \u00e9t\u00e9 trait\u00e9 ou annul\u00e9.',
    payment_success: 'Paiement {status}. Re\u00e7u : {receiptId}',
    payment_fee: 'Frais : {amount}',
    opt_out_success: 'Vous vous \u00eates d\u00e9sabonn\u00e9 des messages promotionnels. R\u00e9pondez START \u00e0 tout moment pour vous r\u00e9abonner.',
    opt_in_success: 'Vous avez accept\u00e9 de recevoir les messages et mises \u00e0 jour SendAm. R\u00e9pondez STOP pour vous d\u00e9sabonner.',
    opted_out_blocked: 'Ce message promotionnel a \u00e9t\u00e9 bloqu\u00e9 car vous \u00eates actuellement d\u00e9sabonn\u00e9. R\u00e9pondez START pour recevoir des mises \u00e0 jour.',
    lang_updated: 'Langue mise \u00e0 jour en {language}.',
    lang_unsupported: 'Langue non prise en charge. Langues prises en charge : {languages}.',
    window_expired_error: 'La fen\u00eatre du service client Meta a expir\u00e9 (24h). Mod\u00e8le approuv\u00e9 requis.',
    template_missing_error: '\u00c9chec de la livraison du mod\u00e8le ou mod\u00e8le manquant/rejet\u00e9.',
    invalid_destination: '"{label}" n\'est pas un contact enregistr\u00e9 ni une adresse Stellar valide. Enregistrez-le d\'abord ou envoyez directement \u00e0 une adresse valide.',
    fallback_menu: 'Je peux vous aider \u00e0 envoyer de l\'argent, consulter votre solde, recevoir de l\'argent ou afficher des re\u00e7us.',
  },
  es: {
    welcome_help: 'SendAm puede ayudarle a enviar dinero, recibir dinero, consultar saldo, contactos, historial de transacciones y recibos.',
    balances_header: 'Sus saldos de SendAm:\n{lines}',
    balance_spendable: '{amount} disponible para enviar',
    receive_header: 'Comparta una de estas direcciones para recibir dinero en SendAm:\n{lines}',
    history_empty: 'No hay transacciones a\u00fan.',
    high_risk_warning: '\u26a0\ufe0f DESTINATARIO DE ALTO RIESGO DETECTADO\nNunca ha enviado dinero a esta direcci\u00f3n antes:\nHuella digital: {fingerprint}\n\n\u00bfConf\u00eda en este destinatario? Responda "SI" para confirmar, o "NO" para cancelar.',
    payment_confirm: 'Por favor confirme este pago:\nMonto: {amount} {asset}\nA: {label}{memoLine}\n{quoteLine}Responda con su PIN para enviar, o "no" para cancelar.',
    payment_confirm_high_risk: 'Destinatario confirmado.\nPor favor confirme este pago:\nMonto: {amount} {asset}\nA: [Destinatario {fingerprint}]\n{memoLine}{quoteLine}Responda con su PIN para enviar, o "no" para cancelar.',
    payment_cancelled: 'Pago cancelado.',
    payment_expired: 'Esa solicitud de pago ha expirado. Por favor comience de nuevo.',
    invalid_high_risk_reply: 'Respuesta no v\u00e1lida. Responda "SI" para confirmar el destinatario de alto riesgo, o "NO" para cancelar.',
    pin_failed: 'Error de verificaci\u00f3n de PIN. Int\u00e9ntelo de nuevo o responda "no" para cancelar.',
    already_processed: 'Ese pago ya fue procesado o cancelado.',
    payment_success: 'Pago {status}. Recibo: {receiptId}',
    payment_fee: 'Comisi\u00f3n: {amount}',
    opt_out_success: 'Se ha dado de baja de los mensajes promocionales. Responda START en cualquier momento para volver a suscribirse.',
    opt_in_success: 'Ha optado por recibir mensajes y actualizaciones de SendAm. Responda STOP para darse de baja.',
    opted_out_blocked: 'Este mensaje promocional fue bloqueado porque actualmente est\u00e1 dado de baja. Responda START para recibir actualizaciones.',
    lang_updated: 'Idioma actualizado a {language}.',
    lang_unsupported: 'Idioma no compatible. Idiomas admitidos: {languages}.',
    window_expired_error: 'Ventana de servicio al cliente de Meta expirada (24h). Se requiere plantilla aprobada.',
    template_missing_error: 'Error en la entrega de la plantilla o plantilla ausente/rechazada.',
    invalid_destination: '"{label}" no es un contacto guardado ni una direcci\u00f3n Stellar v\u00e1lida. Gu\u00e1rdelo primero o env\u00ede a una direcci\u00f3n v\u00e1lida directamente.',
    fallback_menu: 'Puedo ayudarle a enviar dinero, consultar saldo, recibir dinero o mostrar recibos.',
  },
};

const SUPPORTED_LOCALES = ['en', 'fr', 'es'];

const t = (key, params = {}, locale = 'en') => {
  const loc = SUPPORTED_LOCALES.includes(locale) ? locale : 'en';
  let message = (catalog[loc] && catalog[loc][key]) || (catalog['en'] && catalog['en'][key]) || key;

  for (const [paramKey, paramVal] of Object.entries(params)) {
    message = message.replaceAll(`{${paramKey}}`, paramVal != null ? String(paramVal) : '');
  }
  return message;
};

module.exports = {
  catalog,
  SUPPORTED_LOCALES,
  t,
};