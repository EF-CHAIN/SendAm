import { isMockMode } from './mockMode.js';

export const DEMO_BANNER_TEXT =
  'Demo data: this page is using mock responses, not the SendAm API';

/**
 * Non-dismissible banner displayed at the top of an app whenever MSW mock mode
 * is active (dev mode with VITE_USE_MSW=true).
 */
export default function DemoDataBanner({ enabled = isMockMode() }) {
  if (!enabled) return null;

  return (
    <div
      role="status"
      data-testid="demo-data-banner"
      className="w-full bg-amber-100 border-b border-amber-300 text-amber-950 px-4 py-2 text-center text-xs sm:text-sm font-semibold"
    >
      {DEMO_BANNER_TEXT}
    </div>
  );
}
