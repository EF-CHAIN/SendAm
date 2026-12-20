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
    high_risk_warning: '⚠️ HIGH-RISK RECIPIENT DETECTED\nYou have never sent money to this address before:\nFingerprint: {fingerprint}\n\nDo you trust this recipient? Reply "YES" to confirm, or "NO" to cancel.',
    payment_confirm: 'Please confirm this payment:\nAmount: {amount} {asset}\nTo: {label}{memoLine}\n{quoteLine}Reply with your PIN to send, or "no" to cancel.',
    payment_confirm_high_risk: 'Recipient confirmed.\nPlease confirm this payment:\nAmount: {amount} {asset}\nTo: [Recipient {fingerprint}]\n{memoLine}{quoteLine}Reply with your PIN to send, or "no" to cancel.',
    payment_cancelled: 'Payment cancelled.',
    payment_expired: 'That payment request expired. Please start again.',
    request_expired: 'That request is no longer active. Please start again.',
    invalid_high_risk_reply: 'Invalid reply. Please reply "YES" to confirm the high-risk recipient, or "NO" to cancel.',
    pin_failed: 'PIN verification failed. Please try again or reply "no" to cancel.',
    already_processed: 'That payment was already processed or cancelled.',
    payment_success: 'Payment {status}. Receipt: {receiptId}',
    // Why a payment failed after the PIN (whatsapp/paymentFailure.js), #1267.
    payment_failed_quote: 'The quote for this payment is no longer valid, so no money was sent. Please start again to get a new quote.',
    payment_failed_limit: 'This payment is over your sending limit, so no money was sent. Try a smaller amount, or try again later.',
    payment_failed_kyc: 'You need to verify your identity before you can send money. No money was sent.',
    payment_failed_blocked: 'This payment was stopped by our security checks, so no money was sent. Reply "help" to talk to our support team.',
    payment_failed_unavailable: 'We can\'t complete our payment checks right now, so no money was sent. Please try again later.',
    payment_failed_recipient: 'The recipient\'s account can\'t receive this payment, so no money was sent. Check the recipient\'s details with them before trying again.',
    payment_failed_funds: 'You don\'t have enough available balance for this payment and its fees, so no money was sent. Reply "balance" to check what you can send.',
    payment_failed_rejected: 'The Stellar network rejected this payment, so no money was sent. Please check the details and start again.',
    payment_failed_generic: 'We couldn\'t confirm whether this payment went through. Please don\'t send it again yet. Reply "help" to reach our support team and give them this reference: {reference}',
    payment_fee: 'Fee: {amount}',
    payment_recipient_gets_estimate: 'Recipient gets: about {amount}',
    payment_recipient_gets_firm: 'Recipient gets: {amount}',
    payment_rate: 'Rate: 1 {sourceCurrency} = {rate} {targetCurrency}',
    payment_quote_valid_for: 'Quote valid for: {duration} (until {time})',
    duration_minutes: '{count} min',
    duration_seconds: '{count} sec',
    opt_out_success: 'You have unsubscribed from promotional messages. Reply START anytime to opt back in.',
    opt_in_success: 'You have opted in to receive SendAm messages and updates. Reply STOP to opt out.',
    opted_out_blocked: 'This promotional message was blocked because you are currently opted out. Reply START to receive updates.',
    lang_updated: 'Language updated to {language}.',
    window_expired_error: 'Meta customer service window expired (24h). Approved template required.',
    template_missing_error: 'Template delivery failed or template is missing/rejected.',
    invalid_destination: '"{label}" isn\'t a saved contact or a valid Stellar address. Save it first, or send to a valid address directly.',
    fallback_menu: 'I can help you send money, check balance, receive money, or show receipts.',
    // Background-job alerts: deposits (jobs/deposits.jobs.js) and SEP-24
    // anchor status updates (jobs/sep24Poll.job.js), #1316.
    deposit_received: 'You received {amount} {asset}{hint}.',
    deposit_value_hint: ' (~{value})',
    deposit_unrecognized_issuer: 'You received {amount} {asset} from an unrecognized issuer. This is not verified {asset} and no value has been assigned to it. Contact support if you were not expecting this.',
    sep24_action_deposit: 'deposit',
    sep24_action_withdrawal: 'withdrawal',
    sep24_ref: ' (Ref: {id})',
    sep24_detail: ': {message}',
    sep24_link: ' Details: {url}',
    sep24_stellar_tx: ' Stellar tx: {id}.',
    sep24_pending_user_transfer_start: 'Action needed: please send your {amount} to complete your {action}{ref}.{link}',
    sep24_pending_user_transfer_complete: 'Transfer received: your {amount} {action} is now being processed{ref}.',
    sep24_pending_trust: 'Action needed: please establish a trustline for {asset} to receive your {amount} {action}{ref}.',
    sep24_pending_user: 'Action required: our partner needs additional confirmation for your {amount} {action}{ref}.{detail}{link}',
    sep24_pending_external: 'Update: your {amount} {action} is awaiting external payment rail confirmation{ref}.',
    sep24_pending_anchor: 'Update: your {amount} {action} is being processed by our anchor partner{ref}.',
    sep24_pending_stellar: 'Update: your {amount} {action} is settling on the Stellar network{ref}.',
    sep24_completed: 'Your {amount} {action} has been completed{ref}.{stellarTx}',
    sep24_refunded: 'Your {amount} {action} has been refunded{ref}{detail}.',
    sep24_expired: 'Your {amount} {action} session has expired{ref}. Please start a new request when ready.',
    sep24_error: 'Your {amount} {action} failed{ref}{detail}. Please contact support if funds were debited.',
    sep24_no_market: 'Your {amount} {action} could not be completed because the market is currently unavailable{ref}.',
    sep24_too_small: 'Your {amount} {action} failed because the amount is below the minimum limit{ref}.',
    sep24_too_large: 'Your {amount} {action} failed because the amount exceeds the maximum limit{ref}.',
  },
  fr: {
    welcome_help: 'SendAm peut vous aider à envoyer de l\'argent, recevoir de l\'argent, consulter votre solde, vos contacts, l\'historique des transactions et vos reçus.',
    balances_header: 'Vos soldes SendAm :\n{lines}',
    balance_spendable: '{amount} disponible pour envoi',
    receive_header: 'Partagez l\'une de ces adresses pour recevoir de l\'argent sur SendAm :\n{lines}',
    history_empty: 'Aucune transaction pour le moment.',
    high_risk_warning: '⚠️ DESTINATAIRE À HAUT RISQUE DÉTECTÉ\nVous n\'avez jamais envoyé d\'argent à cette adresse auparavant :\nEmpreinte : {fingerprint}\n\nFaites-vous confiance à ce destinataire ? Répondez "OUI" pour confirmer, ou "NON" pour annuler.',
    payment_confirm: 'Veuillez confirmer ce paiement :\nMontant : {amount} {asset}\nÀ : {label}{memoLine}\n{quoteLine}Répondez avec votre code PIN pour envoyer, ou "non" pour annuler.',
    payment_confirm_high_risk: 'Destinataire confirmé.\nVeuillez confirmer ce paiement :\nMontant : {amount} {asset}\nÀ : [Destinataire {fingerprint}]\n{memoLine}{quoteLine}Répondez avec votre code PIN pour envoyer, ou "non" pour annuler.',
    payment_cancelled: 'Paiement annulé.',
    payment_expired: 'Cette demande de paiement a expiré. Veuillez recommencer.',
    request_expired: 'Cette demande n\'est plus active. Veuillez recommencer.',
    invalid_high_risk_reply: 'Réponse non valide. Veuillez répondre par "OUI" pour confirmer le destinataire à haut risque, ou "NON" pour annuler.',
    pin_failed: 'Échec de vérification du code PIN. Veuillez réessayer ou répondre "non" pour annuler.',
    already_processed: 'Ce paiement a déjà été traité ou annulé.',
    payment_success: 'Paiement {status}. Reçu : {receiptId}',
    // Why a payment failed after the PIN (whatsapp/paymentFailure.js), #1267.
    payment_failed_quote: 'Le devis de ce paiement n\'est plus valable, aucun argent n\'a donc été envoyé. Veuillez recommencer pour obtenir un nouveau devis.',
    payment_failed_limit: 'Ce paiement dépasse votre limite d\'envoi, aucun argent n\'a donc été envoyé. Essayez un montant plus petit ou réessayez plus tard.',
    payment_failed_kyc: 'Vous devez vérifier votre identité avant de pouvoir envoyer de l\'argent. Aucun argent n\'a été envoyé.',
    payment_failed_blocked: 'Ce paiement a été arrêté par nos contrôles de sécurité, aucun argent n\'a donc été envoyé. Répondez "help" pour parler à notre équipe d\'assistance.',
    payment_failed_unavailable: 'Nous ne pouvons pas effectuer nos contrôles de paiement pour le moment, aucun argent n\'a donc été envoyé. Veuillez réessayer plus tard.',
    payment_failed_recipient: 'Le compte du destinataire ne peut pas recevoir ce paiement, aucun argent n\'a donc été envoyé. Vérifiez ses coordonnées avec lui avant de réessayer.',
    payment_failed_funds: 'Votre solde disponible ne couvre pas ce paiement et ses frais, aucun argent n\'a donc été envoyé. Répondez "balance" pour voir ce que vous pouvez envoyer.',
    payment_failed_rejected: 'Le réseau Stellar a rejeté ce paiement, aucun argent n\'a donc été envoyé. Veuillez vérifier les détails et recommencer.',
    payment_failed_generic: 'Nous n\'avons pas pu confirmer si ce paiement a abouti. Ne le renvoyez pas pour l\'instant. Répondez "help" pour joindre notre équipe d\'assistance et donnez-lui cette référence : {reference}',
    payment_fee: 'Frais : {amount}',
    payment_recipient_gets_estimate: 'Le destinataire reçoit : environ {amount}',
    payment_recipient_gets_firm: 'Le destinataire reçoit : {amount}',
    payment_rate: 'Taux : 1 {sourceCurrency} = {rate} {targetCurrency}',
    payment_quote_valid_for: 'Devis valable pendant : {duration} (jusqu\'à {time})',
    duration_minutes: '{count} min',
    duration_seconds: '{count} s',
    opt_out_success: 'Vous vous êtes désabonné des messages promotionnels. Répondez START à tout moment pour vous réabonner.',
    opt_in_success: 'Vous avez accepté de recevoir les messages et mises à jour SendAm. Répondez STOP pour vous désabonner.',
    opted_out_blocked: 'Ce message promotionnel a été bloqué car vous êtes actuellement désabonné. Répondez START pour recevoir des mises à jour.',
    lang_updated: 'Langue mise à jour en {language}.',
    window_expired_error: 'La fenêtre du service client Meta a expiré (24h). Modèle approuvé requis.',
    template_missing_error: 'Échec de la livraison du modèle ou modèle manquant/rejeté.',
    invalid_destination: '"{label}" n\'est pas un contact enregistré ni une adresse Stellar valide. Enregistrez-le d\'abord ou envoyez directement à une adresse valide.',
    fallback_menu: 'Je peux vous aider à envoyer de l\'argent, consulter votre solde, recevoir de l\'argent ou afficher des reçus.',
    // Background-job alerts: deposits (jobs/deposits.jobs.js) and SEP-24
    // anchor status updates (jobs/sep24Poll.job.js), #1316.
    deposit_received: 'Vous avez reçu {amount} {asset}{hint}.',
    deposit_value_hint: ' (~{value})',
    deposit_unrecognized_issuer: 'Vous avez reçu {amount} {asset} d\'un émetteur non reconnu. Ce n\'est pas du {asset} vérifié et aucune valeur ne lui a été attribuée. Contactez le support si vous ne vous y attendiez pas.',
    sep24_action_deposit: 'dépôt',
    sep24_action_withdrawal: 'retrait',
    sep24_ref: ' (Réf. : {id})',
    sep24_detail: ' : {message}',
    sep24_link: ' Détails : {url}',
    sep24_stellar_tx: ' Transaction Stellar : {id}.',
    sep24_pending_user_transfer_start: 'Action requise : veuillez envoyer vos {amount} pour finaliser votre {action}{ref}.{link}',
    sep24_pending_user_transfer_complete: 'Transfert reçu : votre {action} de {amount} est en cours de traitement{ref}.',
    sep24_pending_trust: 'Action requise : veuillez créer une trustline pour {asset} afin de recevoir votre {action} de {amount}{ref}.',
    sep24_pending_user: 'Action requise : notre partenaire a besoin d\'une confirmation supplémentaire pour votre {action} de {amount}{ref}.{detail}{link}',
    sep24_pending_external: 'Mise à jour : votre {action} de {amount} attend la confirmation du réseau de paiement externe{ref}.',
    sep24_pending_anchor: 'Mise à jour : votre {action} de {amount} est en cours de traitement par notre partenaire ancre{ref}.',
    sep24_pending_stellar: 'Mise à jour : votre {action} de {amount} est en cours de règlement sur le réseau Stellar{ref}.',
    sep24_completed: 'Votre {action} de {amount} est terminé{ref}.{stellarTx}',
    sep24_refunded: 'Votre {action} de {amount} a été remboursé{ref}{detail}.',
    sep24_expired: 'La session de votre {action} de {amount} a expiré{ref}. Veuillez lancer une nouvelle demande quand vous serez prêt.',
    sep24_error: 'Votre {action} de {amount} a échoué{ref}{detail}. Contactez le support si des fonds ont été débités.',
    sep24_no_market: 'Votre {action} de {amount} n\'a pas pu aboutir car le marché est actuellement indisponible{ref}.',
    sep24_too_small: 'Votre {action} de {amount} a échoué car le montant est inférieur à la limite minimale{ref}.',
    sep24_too_large: 'Votre {action} de {amount} a échoué car le montant dépasse la limite maximale{ref}.',
  },
  es: {
    welcome_help: 'SendAm puede ayudarle a enviar dinero, recibir dinero, consultar saldo, contactos, historial de transacciones y recibos.',
    balances_header: 'Sus saldos de SendAm:\n{lines}',
    balance_spendable: '{amount} disponible para enviar',
    receive_header: 'Comparta una de estas direcciones para recibir dinero en SendAm:\n{lines}',
    history_empty: 'No hay transacciones aún.',
    high_risk_warning: '⚠️ DESTINATARIO DE ALTO RIESGO DETECTADO\nNunca ha enviado dinero a esta dirección antes:\nHuella digital: {fingerprint}\n\n¿Confía en este destinatario? Responda "SI" para confirmar, o "NO" para cancelar.',
    payment_confirm: 'Por favor confirme este pago:\nMonto: {amount} {asset}\nA: {label}{memoLine}\n{quoteLine}Responda con su PIN para enviar, o "no" para cancelar.',
    payment_confirm_high_risk: 'Destinatario confirmado.\nPor favor confirme este pago:\nMonto: {amount} {asset}\nA: [Destinatario {fingerprint}]\n{memoLine}{quoteLine}Responda con su PIN para enviar, o "no" para cancelar.',
    payment_cancelled: 'Pago cancelado.',
    payment_expired: 'Esa solicitud de pago ha expirado. Por favor comience de nuevo.',
    request_expired: 'Esa solicitud ya no está activa. Por favor comience de nuevo.',
    invalid_high_risk_reply: 'Respuesta no válida. Responda "SI" para confirmar el destinatario de alto riesgo, o "NO" para cancelar.',
    pin_failed: 'Error de verificación de PIN. Inténtelo de nuevo o responda "no" para cancelar.',
    already_processed: 'Ese pago ya fue procesado o cancelado.',
    payment_success: 'Pago {status}. Recibo: {receiptId}',
    // Why a payment failed after the PIN (whatsapp/paymentFailure.js), #1267.
    payment_failed_quote: 'La cotización de este pago ya no es válida, por lo que no se envió dinero. Comience de nuevo para obtener una nueva cotización.',
    payment_failed_limit: 'Este pago supera su límite de envío, por lo que no se envió dinero. Pruebe con un monto menor o inténtelo más tarde.',
    payment_failed_kyc: 'Debe verificar su identidad antes de poder enviar dinero. No se envió dinero.',
    payment_failed_blocked: 'Nuestros controles de seguridad detuvieron este pago, por lo que no se envió dinero. Responda "help" para hablar con nuestro equipo de soporte.',
    payment_failed_unavailable: 'No podemos completar nuestras verificaciones de pago en este momento, por lo que no se envió dinero. Inténtelo más tarde.',
    payment_failed_recipient: 'La cuenta del destinatario no puede recibir este pago, por lo que no se envió dinero. Confirme los datos con el destinatario antes de volver a intentarlo.',
    payment_failed_funds: 'Su saldo disponible no cubre este pago y su comisión, por lo que no se envió dinero. Responda "balance" para ver cuánto puede enviar.',
    payment_failed_rejected: 'La red Stellar rechazó este pago, por lo que no se envió dinero. Revise los datos y comience de nuevo.',
    payment_failed_generic: 'No pudimos confirmar si este pago se realizó. No lo envíe de nuevo por ahora. Responda "help" para contactar con nuestro equipo de soporte e indique esta referencia: {reference}',
    payment_fee: 'Comisión: {amount}',
    payment_recipient_gets_estimate: 'El destinatario recibe: aproximadamente {amount}',
    payment_recipient_gets_firm: 'El destinatario recibe: {amount}',
    payment_rate: 'Tipo de cambio: 1 {sourceCurrency} = {rate} {targetCurrency}',
    payment_quote_valid_for: 'Cotización válida por: {duration} (hasta las {time})',
    duration_minutes: '{count} min',
    duration_seconds: '{count} s',
    opt_out_success: 'Se ha dado de baja de los mensajes promocionales. Responda START en cualquier momento para volver a suscribirse.',
    opt_in_success: 'Ha optado por recibir mensajes y actualizaciones de SendAm. Responda STOP para darse de baja.',
    opted_out_blocked: 'Este mensaje promocional fue bloqueado porque actualmente está dado de baja. Responda START para recibir actualizaciones.',
    lang_updated: 'Idioma actualizado a {language}.',
    window_expired_error: 'Ventana de servicio al cliente de Meta expirada (24h). Se requiere plantilla aprobada.',
    template_missing_error: 'Error en la entrega de la plantilla o plantilla ausente/rechazada.',
    invalid_destination: '"{label}" no es un contacto guardado ni una dirección Stellar válida. Guárdelo primero o envíe a una dirección válida directamente.',
    fallback_menu: 'Puedo ayudarle a enviar dinero, consultar saldo, recibir dinero o mostrar recibos.',
    // Background-job alerts: deposits (jobs/deposits.jobs.js) and SEP-24
    // anchor status updates (jobs/sep24Poll.job.js), #1316.
    deposit_received: 'Recibió {amount} {asset}{hint}.',
    deposit_value_hint: ' (~{value})',
    deposit_unrecognized_issuer: 'Recibió {amount} {asset} de un emisor no reconocido. No es {asset} verificado y no se le ha asignado ningún valor. Contacte con soporte si no lo esperaba.',
    sep24_action_deposit: 'depósito',
    sep24_action_withdrawal: 'retiro',
    sep24_ref: ' (Ref.: {id})',
    sep24_detail: ': {message}',
    sep24_link: ' Detalles: {url}',
    sep24_stellar_tx: ' Transacción Stellar: {id}.',
    sep24_pending_user_transfer_start: 'Acción necesaria: envíe sus {amount} para completar su {action}{ref}.{link}',
    sep24_pending_user_transfer_complete: 'Transferencia recibida: su {action} de {amount} se está procesando{ref}.',
    sep24_pending_trust: 'Acción necesaria: establezca una trustline para {asset} para recibir su {action} de {amount}{ref}.',
    sep24_pending_user: 'Acción requerida: nuestro socio necesita una confirmación adicional para su {action} de {amount}{ref}.{detail}{link}',
    sep24_pending_external: 'Actualización: su {action} de {amount} está pendiente de confirmación de la red de pago externa{ref}.',
    sep24_pending_anchor: 'Actualización: su {action} de {amount} está siendo procesado por nuestro socio ancla{ref}.',
    sep24_pending_stellar: 'Actualización: su {action} de {amount} se está liquidando en la red Stellar{ref}.',
    sep24_completed: 'Su {action} de {amount} se ha completado{ref}.{stellarTx}',
    sep24_refunded: 'Su {action} de {amount} ha sido reembolsado{ref}{detail}.',
    sep24_expired: 'La sesión de su {action} de {amount} ha caducado{ref}. Inicie una nueva solicitud cuando esté listo.',
    sep24_error: 'Su {action} de {amount} ha fallado{ref}{detail}. Contacte con soporte si se debitaron fondos.',
    sep24_no_market: 'Su {action} de {amount} no pudo completarse porque el mercado no está disponible en este momento{ref}.',
    sep24_too_small: 'Su {action} de {amount} ha fallado porque el importe está por debajo del límite mínimo{ref}.',
    sep24_too_large: 'Su {action} de {amount} ha fallado porque el importe supera el límite máximo{ref}.',
  },
};

const SUPPORTED_LOCALES = ['en', 'fr', 'es'];

const t = (key, params = {}, locale = 'en') => {
  const loc = SUPPORTED_LOCALES.includes(locale) ? locale : 'en';
  const message = (catalog[loc] && catalog[loc][key]) || (catalog['en'] && catalog['en'][key]) || key;

  // Single pass, so a value that itself contains "{name}" (for example free
  // text from an anchor) is inserted literally and never expanded again.
  return message.replace(/\{(\w+)\}/g, (placeholder, paramKey) => {
    if (!Object.prototype.hasOwnProperty.call(params, paramKey)) return placeholder;
    const paramVal = params[paramKey];
    return paramVal != null ? String(paramVal) : '';
  });
};

module.exports = {
  catalog,
  SUPPORTED_LOCALES,
  t,
};
