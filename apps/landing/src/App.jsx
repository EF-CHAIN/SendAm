import { lazy, Suspense } from 'react';
import { Routes, Route } from 'react-router-dom';
import ErrorBoundary from '@shared/ErrorBoundary.jsx';
import NetworkStatusBanner from '@shared/NetworkStatusBanner.jsx';
import DemoDataBanner from '@shared/DemoDataBanner.jsx';
import I18nProvider from '@/lib/I18nProvider.jsx';
import Navbar from './components/Navbar.jsx';
import Footer from './components/Footer.jsx';
import PWABanner from './components/PWABanner.jsx';
import UpdatePrompt from './components/UpdatePrompt.jsx';
import CookieConsentBanner from './components/CookieConsentBanner.jsx';
import Home from './pages/Home.jsx';
import NotFound from './pages/NotFound.jsx';
import { useTheme } from './lib/theme.js';

const OnboardingStatus = lazy(() => import('./pages/OnboardingStatus.jsx'));
const Corridor = lazy(() => import('./pages/Corridor.jsx'));
const TrackTransfer = lazy(() => import('./pages/TrackTransfer.jsx'));
const Receipt = lazy(() => import('./pages/Receipt.jsx'));
const TRACK_PAGE_ENABLED = import.meta.env.VITE_ENABLE_TRACK_PAGE === 'true';

export default function App() {
  const { theme, toggleTheme } = useTheme();
  return (
    <ErrorBoundary variant="landing">
      <I18nProvider>
      <div className="flex flex-col min-h-screen bg-gray-50 text-dark font-sans">
        <DemoDataBanner />
        <NetworkStatusBanner />
        <Navbar theme={theme} onToggleTheme={toggleTheme} />
        <main className="flex-grow w-full min-w-0">
          <Suspense fallback={null}>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/onboarding" element={<OnboardingStatus />} />
              <Route path="/corridors/:id" element={<Corridor />} />
              <Route path="/receipt/:id" element={TRACK_PAGE_ENABLED ? <TrackTransfer /> : <Receipt />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </main>
        <Footer />
        <PWABanner />
        <UpdatePrompt />
        <CookieConsentBanner />
      </div>
      </I18nProvider>
    </ErrorBoundary>
  );
}
