import { useState, useEffect, useRef } from 'react';
import { Smartphone, Lock, Send, CheckCircle2, ArrowRight, ArrowLeft, RefreshCw, Sparkles, ChevronDown, Camera, FileText, Trash2, UploadCloud } from 'lucide-react';
import { whatsappCta } from '@/lib/links.js';
import { compressImageForUpload } from '@/lib/imageCompression.js';
import { COUNTRY_PRESETS, formatE164 } from '@/lib/phoneFormat.js';

const STORAGE_KEY = 'sendam_onboarding_draft_v1';
const DEFAULT_AMOUNT = '25.00';
const DEFAULT_RECIPIENT = '+233 241 987 654';

const DEFAULT_COUNTRY = COUNTRY_PRESETS[0]; // Nigeria

/** Strip non-digit characters from a phone string. */
function digitsOnly(str) {
  return str.replace(/\D/g, '');
}

/** Compound phone picker: flag dropdown + auto-formatting number input. */
function CountryPhonePicker({ country, onCountryChange, phone, onPhoneChange }) {
  const [open, setOpen] = useState(false);
  const selectedIndex = Math.max(
    0,
    COUNTRY_PRESETS.findIndex((preset) => preset.code === country.code)
  );
  const [activeIndex, setActiveIndex] = useState(selectedIndex);
  const ref = useRef(null);
  const triggerRef = useRef(null);
  const optionRefs = useRef([]);

  // Close dropdown on outside click
  useEffect(() => {
    function handleClick(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // Move focus to the active option whenever the listbox opens or activeIndex changes
  useEffect(() => {
    if (open) {
      optionRefs.current[activeIndex]?.focus();
    }
  }, [open, activeIndex]);

  function openListbox(initialIndex = selectedIndex) {
    setActiveIndex(initialIndex);
    setOpen(true);
  }

  function closeListbox({ restoreFocus = false } = {}) {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }

  function handleCountrySelect(preset, { restoreFocus = false } = {}) {
    onCountryChange(preset);
    // Re-format existing digits against new country
    const raw = digitsOnly(phone);
    onPhoneChange(formatE164(raw, preset));
    closeListbox({ restoreFocus });
  }

  function handleTriggerKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openListbox(selectedIndex);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      closeListbox({ restoreFocus: true });
    }
  }

  function handleListboxKeyDown(e) {
    const lastIndex = COUNTRY_PRESETS.length - 1;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIndex((idx) => Math.min(idx + 1, lastIndex));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIndex((idx) => Math.max(idx - 1, 0));
        break;
      case 'Home':
        e.preventDefault();
        setActiveIndex(0);
        break;
      case 'End':
        e.preventDefault();
        setActiveIndex(lastIndex);
        break;
      case 'Enter':
      case ' ': {
        e.preventDefault();
        const chosen = COUNTRY_PRESETS[activeIndex];
        if (chosen) handleCountrySelect(chosen, { restoreFocus: true });
        break;
      }
      case 'Escape':
        e.preventDefault();
        closeListbox({ restoreFocus: true });
        break;
      case 'Tab':
        closeListbox();
        break;
      default:
        break;
    }
  }

  function handleInput(e) {
    const raw = digitsOnly(e.target.value);
    onPhoneChange(formatE164(raw, country));
  }

  const isValid = country.regex.test(phone.replace(/\s/g, ''));
  const activeOptionId = `wizard-country-option-${COUNTRY_PRESETS[activeIndex]?.code ?? country.code}`;

  return (
    <div className="relative max-w-md" ref={ref}>
      <div className={`flex rounded-xl border ${
        isValid ? 'border-emerald-400 ring-1 ring-emerald-300/60' : 'border-slate-200'
      } overflow-hidden focus-within:ring-2 focus-within:ring-primary/20 focus-within:border-primary transition`}>
        {/* Country flag dropdown trigger */}
        <button
          ref={triggerRef}
          type="button"
          id="wizard-country-picker"
          aria-label={`Selected country: ${country.name} (${country.dialCode}). Click to change.`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? 'wizard-country-listbox' : undefined}
          onClick={() => (open ? closeListbox() : openListbox(selectedIndex))}
          onKeyDown={handleTriggerKeyDown}
          className="flex items-center gap-1.5 px-3 py-3 bg-slate-50 border-r border-slate-200 text-slate-700 hover:bg-slate-100 transition shrink-0 text-sm font-medium"
        >
          <span aria-hidden="true" className="text-xl leading-none">{country.flag}</span>
          <span className="text-xs text-slate-500">{country.dialCode}</span>
          <ChevronDown className="w-3 h-3 text-slate-400" aria-hidden="true" />
        </button>

        {/* Phone number input */}
        <div className="relative flex-1">
          <Smartphone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" aria-hidden="true" />
          <input
            id="wizard-phone"
            type="tel"
            inputMode="numeric"
            aria-label="WhatsApp Phone Number"
            aria-invalid={!isValid}
            aria-describedby="wizard-phone-hint"
            value={phone}
            onChange={handleInput}
            placeholder={country.placeholder}
            className="w-full pl-9 pr-4 py-3 bg-white text-slate-900 font-medium focus:outline-none text-sm"
          />
        </div>
      </div>

      {/* Validation hint */}
      <p id="wizard-phone-hint" className={`mt-1 text-xs ${
        isValid ? 'text-emerald-600' : 'text-slate-400'
      }`}>
        {isValid ? '✓ Valid E.164 format' : `Format: ${country.placeholder}`}
      </p>

      {/* Country dropdown listbox */}
      {open && (
        <ul
          id="wizard-country-listbox"
          role="listbox"
          aria-label="Select country"
          aria-activedescendant={activeOptionId}
          onKeyDown={handleListboxKeyDown}
          className="absolute z-50 top-full mt-1 left-0 w-56 bg-white rounded-xl border border-slate-200 shadow-lg overflow-hidden"
        >
          {COUNTRY_PRESETS.map((preset, index) => (
            <li
              key={preset.code}
              id={`wizard-country-option-${preset.code}`}
              ref={(el) => {
                optionRefs.current[index] = el;
              }}
              role="option"
              tabIndex={index === activeIndex ? 0 : -1}
              aria-selected={preset.code === country.code}
              onClick={() => handleCountrySelect(preset)}
              onMouseEnter={() => setActiveIndex(index)}
              className={`flex items-center gap-3 px-4 py-2.5 cursor-pointer text-sm hover:bg-slate-50 focus:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary transition ${
                preset.code === country.code ? 'bg-primary/5 text-primary font-semibold' : 'text-slate-700'
              }`}
            >
              <span className="text-xl" aria-hidden="true">{preset.flag}</span>
              <span>{preset.name}</span>
              <span className="ml-auto text-xs text-slate-400">{preset.dialCode}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function loadDraft() {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      phone: typeof parsed.phone === 'string' ? parsed.phone : undefined,
      transferAmount: typeof parsed.transferAmount === 'string' ? parsed.transferAmount : undefined,
      recipient: typeof parsed.recipient === 'string' ? parsed.recipient : undefined,
      currentStep: typeof parsed.currentStep === 'number' && parsed.currentStep >= 1 && parsed.currentStep <= 3 ? parsed.currentStep : 1,
    };
  } catch {
    return null;
  }
}

function saveDraft(data) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    // Explicit allowlist excluding sensitive PIN
    const payload = {
      phone: data.phone,
      transferAmount: data.transferAmount,
      recipient: data.recipient,
      currentStep: data.currentStep,
      savedAt: Date.now(),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Gracefully ignore QuotaExceededError or security restrictions
  }
}

function clearDraft() {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore error
  }
}

const ACCEPTED_DOC_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
const MAX_DOCS = 3;

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const STEPS = [
  {
    id: 1,
    title: 'Phone Registration',
    subtitle: 'Link your WhatsApp number to an on-chain Stellar wallet',
    icon: Smartphone,
  },
  {
    id: 2,
    title: 'Create Security PIN',
    subtitle: 'Set a 4-digit PIN to authorize every payment confirmation',
    icon: Lock,
  },
  {
    id: 3,
    title: 'First Transfer Simulation',
    subtitle: 'Test sending instant cross-border funds over Stellar rails',
    icon: Send,
  },
];

export default function OnboardingWizard() {
  const initialDraft = loadDraft();
  const [currentStep, setCurrentStep] = useState(initialDraft?.currentStep || 1);
  const [selectedCountry, setSelectedCountry] = useState(DEFAULT_COUNTRY);
  const [phone, setPhone] = useState(
    initialDraft?.phone ?? `${DEFAULT_COUNTRY.dialCode} ${DEFAULT_COUNTRY.format('8012345678')}`
  );
  const [pin, setPin] = useState(['', '', '', '']);
  const [transferAmount, setTransferAmount] = useState(initialDraft?.transferAmount ?? DEFAULT_AMOUNT);
  const [recipient, setRecipient] = useState(initialDraft?.recipient ?? DEFAULT_RECIPIENT);
  const [simulating, setSimulating] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [stepError, setStepError] = useState('');
  const [idDocs, setIdDocs] = useState([]);
  const [dragActive, setDragActive] = useState(false);
  const browseInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const nextDocIdRef = useRef(1);

  // The ref mirrors state so async compression callbacks and the unmount
  // cleanup always see the current list.
  const idDocsRef = useRef(idDocs);
  const commitIdDocs = (next) => {
    idDocsRef.current = next;
    setIdDocs(next);
  };
  const patchIdDoc = (id, patch) =>
    commitIdDocs(idDocsRef.current.map((doc) => (doc.id === id ? { ...doc, ...patch } : doc)));

  // Preview URLs are browser resources; release whatever is left on unmount.
  useEffect(
    () => () => {
      for (const doc of idDocsRef.current) {
        if (doc.previewUrl) URL.revokeObjectURL(doc.previewUrl);
      }
    },
    []
  );

  // Photos are shrunk on-device before upload; PDFs go through untouched.
  const compressIdDoc = async (id, file) => {
    try {
      const blob = await compressImageForUpload(file, {
        onProgress: (progress) => patchIdDoc(id, { progress }),
      });
      patchIdDoc(id, { status: 'ready', progress: 100, blob, sizeKb: Math.round(blob.size / 1024) });
    } catch (err) {
      patchIdDoc(id, { status: 'error', message: err.message });
    }
  };

  const addIdDocs = (fileList) => {
    const incoming = Array.from(fileList || []).filter((file) => ACCEPTED_DOC_TYPES.includes(file.type));
    const room = Math.max(0, MAX_DOCS - idDocsRef.current.length);
    const accepted = incoming.slice(0, room);
    if (accepted.length === 0) return;
    const added = accepted.map((file) => {
      const isImage = file.type.startsWith('image/');
      return {
        id: nextDocIdRef.current++,
        name: file.name,
        size: file.size,
        type: file.type,
        previewUrl: isImage ? URL.createObjectURL(file) : null,
        status: isImage ? 'compressing' : 'ready',
        progress: 0,
        sizeKb: 0,
        blob: isImage ? null : file,
        message: '',
      };
    });
    commitIdDocs([...idDocsRef.current, ...added]);
    added.forEach((doc, index) => {
      if (doc.status === 'compressing') compressIdDoc(doc.id, accepted[index]);
    });
  };

  const removeIdDoc = (id) => {
    const doc = idDocsRef.current.find((d) => d.id === id);
    if (doc?.previewUrl) URL.revokeObjectURL(doc.previewUrl);
    commitIdDocs(idDocsRef.current.filter((d) => d.id !== id));
  };

  const handleDrop = (event) => {
    event.preventDefault();
    setDragActive(false);
    addIdDocs(event.dataTransfer?.files);
  };
  const [showDraftBanner, setShowDraftBanner] = useState(Boolean(initialDraft));

  useEffect(() => {
    if (completed) {
      clearDraft();
      return;
    }
    const timer = setTimeout(() => {
      saveDraft({ phone, transferAmount, recipient, currentStep });
    }, 500);
    return () => clearTimeout(timer);
  }, [phone, transferAmount, recipient, currentStep, completed]);

  const handlePinChange = (index, value) => {
    const cleaned = value.replace(/\D/g, '');
    const digit = cleaned.length > 1 ? cleaned.slice(-1) : cleaned;
    const newPin = [...pin];
    newPin[index] = digit;
    setPin(newPin);
    if (stepError) setStepError('');
  };

  const validateCurrentStep = () => {
    if (currentStep === 1) {
      if (!selectedCountry.regex.test(phone.replace(/\s/g, ''))) {
        return `Please enter a valid ${selectedCountry.name} phone number (e.g. ${selectedCountry.placeholder}).`;
      }
      return '';
    }
    if (currentStep === 2) {
      if (!pin.every((d) => /^\d$/.test(d))) {
        return 'Please enter all 4 digits of your security PIN to continue.';
      }
      return '';
    }
    if (currentStep === 3) {
      const amount = Number(transferAmount);
      if (!transferAmount.trim() || !Number.isFinite(amount) || amount <= 0) {
        return 'Please enter a valid transfer amount greater than 0.';
      }
      if (digitsOnly(recipient).length < 7) {
        return 'Please enter a valid recipient phone number.';
      }
      return '';
    }
    return '';
  };

  const handleNext = () => {
    const validationError = validateCurrentStep();
    if (validationError) {
      setStepError(validationError);
      return;
    }
    setStepError('');

    if (currentStep < 3) {
      setCurrentStep((s) => s + 1);
    } else {
      setSimulating(true);
      setTimeout(() => {
        setSimulating(false);
        setCompleted(true);
        clearDraft();
      }, 1200);
    }
  };

  const handlePrev = () => {
    if (currentStep > 1) {
      setCurrentStep((s) => s - 1);
      setCompleted(false);
      setStepError('');
    }
  };

  // With no VITE_WHATSAPP_NUMBER there is no real wallet to start, so the
  // button points at "How it works" instead of a bare wa.me link.
  const completionCta = whatsappCta('create wallet', 'Start Real Wallet on WhatsApp');

  const handleReset = () => {
    clearDraft();
    setCurrentStep(1);
    setCompleted(false);
    setSimulating(false);
    setStepError('');
    setPin(['', '', '', '']);
    setSelectedCountry(DEFAULT_COUNTRY);
    setPhone(`${DEFAULT_COUNTRY.dialCode} ${DEFAULT_COUNTRY.format('8012345678')}`);
    setTransferAmount(DEFAULT_AMOUNT);
    setRecipient(DEFAULT_RECIPIENT);
    setShowDraftBanner(false);
  };

  const handleClearDraft = () => {
    clearDraft();
    setCurrentStep(1);
    setStepError('');
    setPin(['', '', '', '']);
    setSelectedCountry(DEFAULT_COUNTRY);
    setPhone(`${DEFAULT_COUNTRY.dialCode} ${DEFAULT_COUNTRY.format('8012345678')}`);
    setTransferAmount(DEFAULT_AMOUNT);
    setRecipient(DEFAULT_RECIPIENT);
    setShowDraftBanner(false);
  };

  return (
    <section id="demo-wizard" className="py-16 sm:py-24 bg-slate-50 border-y border-slate-200/60">
      <div className="container mx-auto px-4 sm:px-6 max-w-4xl">
        <div className="text-center max-w-2xl mx-auto mb-12">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-primary/10 text-primary mb-3">
            <Sparkles className="w-3.5 h-3.5" />
            Interactive Experience
          </div>
          <h2 className="text-3xl font-extrabold text-slate-900 tracking-tight sm:text-4xl">
            Experience 3-step onboarding in 60 seconds
          </h2>
          <p className="mt-3 text-slate-600 text-base sm:text-lg">
            No crypto downloads, seed phrases, or gas fees. Test how SendAm turns any WhatsApp account into an instant Stellar payment wallet.
          </p>
        </div>

        {/* Wizard Container Card */}
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          {showDraftBanner && (
            <div
              data-testid="resume-draft-banner"
              role="status"
              className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-3.5 bg-emerald-50 border-b border-emerald-200/80 text-emerald-900"
            >
              <div className="flex items-center gap-2.5 text-xs sm:text-sm font-medium">
                <Sparkles className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                <span>
                  <strong className="font-semibold text-emerald-950">Resume your application:</strong> We restored your saved draft from your last session.
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  data-testid="resume-draft-button"
                  onClick={() => setShowDraftBanner(false)}
                  className="px-3 py-1 text-xs font-semibold bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition"
                >
                  Resume
                </button>
                <button
                  type="button"
                  data-testid="clear-draft-button"
                  onClick={handleClearDraft}
                  className="px-3 py-1 text-xs font-semibold text-emerald-800 hover:text-emerald-950 hover:bg-emerald-100 rounded-lg transition"
                >
                  Clear draft
                </button>
              </div>
            </div>
          )}

          {/* Step Indicator Header */}
          <div className="grid grid-cols-3 border-b border-slate-100 bg-slate-50/50">
            {STEPS.map((step) => {
              const isActive = currentStep === step.id;
              const isPast = currentStep > step.id || completed;
              return (
                <div
                  key={step.id}
                  className={`p-4 sm:p-5 flex items-center gap-3 transition-colors border-r last:border-r-0 border-slate-100 ${
                    isActive ? 'bg-white border-b-2 border-b-primary font-semibold text-primary' : 'text-slate-500'
                  }`}
                >
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 text-xs font-bold ${
                      isPast
                        ? 'bg-emerald-100 text-emerald-700'
                        : isActive
                        ? 'bg-primary text-white'
                        : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {isPast ? <CheckCircle2 className="w-4 h-4" /> : step.id}
                  </div>
                  <div className="hidden sm:block text-left">
                    <div className="text-xs uppercase tracking-wider text-slate-400">Step {step.id}</div>
                    <div className={`text-sm ${isActive ? 'text-slate-900 font-bold' : 'text-slate-600'}`}>
                      {step.title}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Wizard Body */}
          <div className="p-6 sm:p-10 min-h-[320px] flex flex-col justify-between">
            {!completed ? (
              <div>
                {/* Step 1: Phone Registration */}
                {currentStep === 1 && (
                  <div className="space-y-6 animate-fade-in">
                    <div>
                      <h3 className="text-xl font-bold text-slate-900">Enter your WhatsApp phone number</h3>
                      <p className="text-sm text-slate-600 mt-1">
                        SendAm will automatically provision an on-chain non-custodial Stellar wallet tied to your phone number.
                      </p>
                    </div>
                    <div>
                      <label htmlFor="wizard-phone" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2">
                        WhatsApp Phone Number
                      </label>
                      <CountryPhonePicker
                        country={selectedCountry}
                        onCountryChange={(preset) => {
                          setSelectedCountry(preset);
                          if (stepError) setStepError('');
                        }}
                        phone={phone}
                        onPhoneChange={(nextPhone) => {
                          setPhone(nextPhone);
                          if (stepError) setStepError('');
                        }}
                      />
                    </div>
                    {/* Identity document upload */}
                    <div>
                      <span
                        id="wizard-id-docs-label"
                        className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2"
                      >
                        Identity Document ({idDocs.length}/{MAX_DOCS})
                      </span>
                      <div
                        data-testid="id-doc-dropzone"
                        aria-labelledby="wizard-id-docs-label"
                        onDragOver={(event) => {
                          event.preventDefault();
                          setDragActive(true);
                        }}
                        onDragLeave={() => setDragActive(false)}
                        onDrop={handleDrop}
                        className={`rounded-xl border-2 border-dashed p-5 text-center transition-colors ${
                          dragActive ? 'border-primary bg-primary/5' : 'border-slate-200 bg-slate-50/60'
                        }`}
                      >
                        <UploadCloud className="w-7 h-7 mx-auto text-slate-400" aria-hidden="true" />
                        <p className="mt-2 text-sm text-slate-600">
                          Drag and drop a photo or PDF of your ID here, or
                        </p>
                        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                          <button
                            type="button"
                            onClick={() => browseInputRef.current?.click()}
                            disabled={idDocs.length >= MAX_DOCS}
                            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 transition"
                          >
                            <FileText className="w-4 h-4" aria-hidden="true" />
                            Browse Files
                          </button>
                          <button
                            type="button"
                            onClick={() => cameraInputRef.current?.click()}
                            disabled={idDocs.length >= MAX_DOCS}
                            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-slate-200 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 transition"
                          >
                            <Camera className="w-4 h-4" aria-hidden="true" />
                            Take Photo
                          </button>
                        </div>
                        <p className="mt-2 text-[11px] text-slate-400">
                          JPEG, PNG, WebP, GIF or PDF. Nothing is uploaded in this demo — previews stay on your device.
                        </p>
                        <input
                          ref={browseInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp,image/gif,application/pdf"
                          multiple
                          onChange={(event) => {
                            addIdDocs(event.target.files);
                            event.target.value = '';
                          }}
                          className="sr-only"
                          aria-label="Browse identity document files"
                        />
                        <input
                          ref={cameraInputRef}
                          type="file"
                          accept="image/*"
                          capture="environment"
                          onChange={(event) => {
                            addIdDocs(event.target.files);
                            event.target.value = '';
                          }}
                          className="sr-only"
                          aria-label="Take a photo of your identity document"
                        />
                      </div>

                      {idDocs.length > 0 && (
                        <ul className="mt-3 space-y-2" aria-label="Uploaded identity documents">
                          {idDocs.map((doc) => (
                            <li
                              key={doc.id}
                              className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-2.5"
                            >
                              {doc.previewUrl ? (
                                <img
                                  src={doc.previewUrl}
                                  alt={`Preview of ${doc.name}`}
                                  className="h-12 w-12 shrink-0 rounded-lg object-cover border border-slate-100"
                                />
                              ) : (
                                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                                  <FileText className="w-6 h-6" aria-hidden="true" />
                                </span>
                              )}
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium text-slate-800">{doc.name}</span>
                                <span className="block text-xs text-slate-400">{formatFileSize(doc.size)}</span>
                                {doc.status === 'compressing' && (
                                  <span className="mt-1 block">
                                    <span
                                      role="progressbar"
                                      aria-label={`Compressing identity photo ${doc.name}`}
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={doc.progress}
                                      className="block h-1.5 w-full overflow-hidden rounded-full bg-slate-200"
                                    >
                                      <span
                                        className="block h-full bg-primary transition-all duration-200"
                                        style={{ width: `${doc.progress}%` }}
                                      />
                                    </span>
                                    <span className="mt-1 block text-xs text-slate-500">Compressing photo… {doc.progress}%</span>
                                  </span>
                                )}
                                {doc.status === 'ready' && doc.sizeKb > 0 && (
                                  <span role="status" className="mt-1 block text-xs font-semibold text-emerald-700">
                                    Photo ready to upload ({doc.sizeKb} KB)
                                  </span>
                                )}
                                {doc.status === 'error' && (
                                  <span role="alert" className="mt-1 block text-xs font-semibold text-red-700">
                                    {doc.message}
                                  </span>
                                )}
                              </span>
                              <button
                                type="button"
                                onClick={() => removeIdDoc(doc.id)}
                                aria-label={`Remove ${doc.name}`}
                                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-red-50 hover:text-red-600 transition"
                              >
                                <Trash2 className="w-4 h-4" aria-hidden="true" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="p-4 bg-emerald-50/70 border border-emerald-200/60 rounded-xl flex items-start gap-3">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                      <div className="text-xs text-emerald-800">
                        <span className="font-bold">Automated Stellar Provisioning:</span> When registered, a keypair is generated and automatically funded with starter testnet reserves and an active USDC trustline.
                      </div>
                    </div>
                  </div>
                )}

                {/* Step 2: PIN Creation */}
                {currentStep === 2 && (
                  <div className="space-y-6 animate-fade-in">
                    <div>
                      <h3 className="text-xl font-bold text-slate-900">Set your 4-digit security PIN</h3>
                      <p className="text-sm text-slate-600 mt-1">
                        Your PIN is encrypted with argon2id and is required before any payment is dispatched over the blockchain.
                      </p>
                    </div>
                    <div>
                      <span id="wizard-pin-label" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2">
                        4-Digit PIN
                      </span>
                      <div role="group" aria-labelledby="wizard-pin-label" className="flex gap-3 max-w-xs">
                        {[0, 1, 2, 3].map((idx) => (
                          <input
                            key={idx}
                            id={`wizard-pin-${idx}`}
                            type="password"
                            inputMode="numeric"
                            maxLength={1}
                            aria-label={`PIN digit ${idx + 1}`}
                            value={pin[idx]}
                            onChange={(e) => handlePinChange(idx, e.target.value)}
                            className="w-12 h-14 text-center text-xl font-bold rounded-xl border border-slate-200 text-slate-900 focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition"
                            placeholder="•"
                          />
                        ))}
                      </div>
                    </div>
                    <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl flex items-start gap-3">
                      <Lock className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                      <div className="text-xs text-slate-600">
                        <span className="font-bold text-slate-900">Zero Trust Confirmation:</span> Every transaction sends an interactive WhatsApp confirmation requiring this PIN before Stellar network broadcast.
                      </div>
                    </div>
                  </div>
                )}

                {/* Step 3: First Transfer */}
                {currentStep === 3 && (
                  <div className="space-y-6 animate-fade-in">
                    <div>
                      <h3 className="text-xl font-bold text-slate-900">Simulate your first transfer</h3>
                      <p className="text-sm text-slate-600 mt-1">
                        Select an amount and recipient to test immediate cross-border settlement.
                      </p>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label htmlFor="wizard-amount" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2">
                          Transfer Amount (USDC)
                        </label>
                        <input
                          id="wizard-amount"
                          type="text"
                          value={transferAmount}
                          onChange={(e) => {
                            setTransferAmount(e.target.value);
                            if (stepError) setStepError('');
                          }}
                          className="w-full px-4 py-3 rounded-xl border border-slate-200 text-slate-900 font-bold focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition"
                        />
                      </div>
                      <div>
                        <label htmlFor="wizard-recipient" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-2">
                          Recipient Phone
                        </label>
                        <input
                          id="wizard-recipient"
                          type="text"
                          value={recipient}
                          onChange={(e) => {
                            setRecipient(e.target.value);
                            if (stepError) setStepError('');
                          }}
                          className="w-full px-4 py-3 rounded-xl border border-slate-200 text-slate-900 font-medium focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary transition"
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* Completion State */
              <div className="text-center py-6 animate-fade-in space-y-4">
                <div className="w-16 h-16 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto shadow-inner">
                  <CheckCircle2 className="w-10 h-10" />
                </div>
                <h3 className="text-2xl font-black text-slate-900 tracking-tight">
                  Simulated Onboarding & Transfer Complete!
                </h3>
                <p className="text-sm text-slate-600 max-w-md mx-auto">
                  This was a simulation in your browser. Nothing was created on the Stellar network and no money moved. Once SendAm's WhatsApp bot is live, a payment like this one would be sent by typing:
                </p>
                <div className="inline-block bg-slate-900 text-emerald-400 font-mono text-sm px-4 py-2 rounded-lg shadow-sm">
                  send 25 usdc to {recipient}
                </div>
                <div className="pt-4 flex flex-col sm:flex-row items-center justify-center gap-3">
                  <a
                    href={completionCta.href}
                    {...(completionCta.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-primary font-semibold text-white hover:bg-emerald-600 shadow-md shadow-emerald-600/20 transition"
                  >
                    {completionCta.label}
                    <ArrowRight className="w-4 h-4" />
                  </a>
                  <button
                    type="button"
                    onClick={handleReset}
                    className="inline-flex items-center gap-2 px-4 py-3 rounded-xl border border-slate-200 text-slate-700 font-medium hover:bg-slate-50 transition"
                  >
                    <RefreshCw className="w-4 h-4" />
                    Reset Simulation
                  </button>
                </div>
              </div>
            )}

            {/* Validation Error Alert */}
            {!completed && stepError && (
              <div
                role="alert"
                data-testid="wizard-step-error"
                className="mt-5 px-4 py-3 rounded-xl bg-red-50 border border-red-200 text-sm font-medium text-red-700"
              >
                {stepError}
              </div>
            )}

            {/* Wizard Controls Footer */}
            {!completed && (
              <div className="flex items-center justify-between pt-8 mt-6 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handlePrev}
                  disabled={currentStep === 1}
                  className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold transition ${
                    currentStep === 1
                      ? 'text-slate-300 cursor-not-allowed'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                  }`}
                >
                  <ArrowLeft className="w-4 h-4" />
                  Back
                </button>

                <button
                  type="button"
                  onClick={handleNext}
                  disabled={simulating}
                  className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-primary text-white text-sm font-semibold hover:bg-emerald-600 shadow-sm transition"
                >
                  {simulating ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Settling on Stellar...
                    </>
                  ) : currentStep === 3 ? (
                    <>
                      Execute Simulation
                      <Send className="w-4 h-4" />
                    </>
                  ) : (
                    <>
                      Next Step
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
