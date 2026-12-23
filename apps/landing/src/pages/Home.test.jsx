import { beforeAll, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { loadCorridorGlobe, loadCurrencyCalculator, loadOnboardingWizard } from '@/lib/lazySections.js';

describe('Home code splitting', () => {
  // Compile the lazy chunks once up front, so React.lazy resolves from the module cache and the
  // render assertions below do not race the transform of three sections under a loaded runner.
  beforeAll(async () => {
    await Promise.all([loadCurrencyCalculator(), loadCorridorGlobe(), loadOnboardingWizard()]);
  }, 60_000);

  it('imports CorridorGlobe and CurrencyCalculator only dynamically', () => {
    const home = readFileSync(path.join(process.cwd(), 'src/pages/Home.jsx'), 'utf8');
    expect(home).not.toMatch(/^import \w+ from '@\/components\/(CurrencyCalculator|CorridorGlobe)/m);
    expect(home).toMatch(/lazy\(loadCurrencyCalculator\)/);
    expect(home).toMatch(/lazy\(loadCorridorGlobe\)/);
    const loaders = readFileSync(path.join(process.cwd(), 'src/lib/lazySections.js'), 'utf8');
    expect(loaders).toMatch(/import\('@\/components\/CurrencyCalculator\.jsx'\)/);
    expect(loaders).toMatch(/import\('@\/components\/CorridorGlobe\.jsx'\)/);
    expect(home).not.toMatch(/^import \w+ from '@\/components\/OnboardingWizard/m);
    expect(home).toMatch(/lazy\(loadOnboardingWizard\)/);
    expect(loaders).toMatch(/import\('@\/components\/OnboardingWizard\.jsx'\)/);
  });

  it('renders placeholders below the fold and the lazy sections once visible', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const { default: Home } = await import('./Home.jsx');
    render(
      <MemoryRouter>
        <Home />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: /see how much your recipient gets/i })).toBeInTheDocument();
    expect(document.getElementById('calculator')).not.toBeNull();
    expect(document.getElementById('geo-corridors')).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it('keeps the onboarding wizard out of the initial render until its section is reached', async () => {
    const observed = new Map();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback) {
          this.callback = callback;
        }
        observe(node) {
          observed.set(node.querySelector('section')?.id, this);
        }
        disconnect() {}
      },
    );
    const { default: Home } = await import('./Home.jsx');
    render(
      <MemoryRouter>
        <Home />
      </MemoryRouter>,
    );

    const placeholder = document.getElementById('demo-wizard');
    expect(placeholder).toHaveAttribute('data-testid', 'lazy-section-placeholder');
    expect(document.getElementById('wizard-phone')).toBeNull();

    const observer = observed.get('demo-wizard');
    act(() => observer.callback([{ isIntersecting: true }]));

    expect(await screen.findByLabelText(/phone/i, { selector: '#wizard-phone' })).toBeInTheDocument();
    expect(document.getElementById('demo-wizard')).not.toHaveAttribute('data-testid');
    vi.unstubAllGlobals();
  });
});
