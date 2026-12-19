import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import CtaBand from './CtaBand.jsx';

describe('CtaBand', () => {
  it('renders the headline as a level-2 heading', () => {
    render(<CtaBand />);
    expect(
      screen.getByRole('heading', { level: 2, name: 'See how a SendAm transfer works' })
    ).toBeInTheDocument();
  });

  it('only promises what works without a configured WhatsApp number', () => {
    render(<CtaBand />);
    expect(
      screen.getByText(/SendAm is an MVP on the Stellar testnet, so no real money moves\./)
    ).toBeInTheDocument();
    expect(screen.queryByText(/60 seconds/)).not.toBeInTheDocument();
    expect(screen.queryByText(/settle in seconds/)).not.toBeInTheDocument();
  });

  it('renders exactly one call to action', () => {
    render(<CtaBand />);
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  describe('without a configured WhatsApp number', () => {
    it('says the bot is coming soon and links to How it works in the same tab', () => {
      render(<CtaBand corridor="uk-ng" />);
      const cta = screen.getByRole('link', { name: 'WhatsApp bot coming soon' });
      expect(cta).toHaveAttribute('href', '#how-it-works');
      expect(cta).not.toHaveAttribute('target');
      expect(screen.queryByRole('link', { name: 'Start on WhatsApp' })).not.toBeInTheDocument();
      expect(cta.getAttribute('href')).not.toContain('wa.me');
    });
  });

  describe('with a configured WhatsApp number', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    const loadConfigured = async () => {
      vi.stubEnv('VITE_WHATSAPP_NUMBER', '2348012345678');
      vi.resetModules();
      const [{ default: ConfiguredCtaBand }, links] = await Promise.all([
        import('./CtaBand.jsx'),
        import('@/lib/links.js'),
      ]);
      return { ConfiguredCtaBand, whatsappUrl: links.whatsappUrl };
    };

    it('points the CTA at the WhatsApp "create wallet" deep link', async () => {
      const { ConfiguredCtaBand, whatsappUrl } = await loadConfigured();
      render(<ConfiguredCtaBand />);
      const cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
      expect(cta).toHaveAttribute('href', whatsappUrl('create wallet'));
      expect(cta.getAttribute('href')).toMatch(/^https:\/\/wa\.me\/2348012345678\?text=/);
    });

    it('opens the CTA in a new tab without leaking the opener', async () => {
      const { ConfiguredCtaBand } = await loadConfigured();
      render(<ConfiguredCtaBand />);
      const cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
      expect(cta).toHaveAttribute('target', '_blank');
      expect(cta).toHaveAttribute('rel', expect.stringContaining('noopener'));
      expect(cta).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
    });

    describe('localized corridor greeting deep-link', () => {
      it('encodes localized greeting when corridor id is provided', async () => {
        const { ConfiguredCtaBand, whatsappUrl } = await loadConfigured();
        render(<ConfiguredCtaBand corridor="uk-ng" />);
        const cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute(
          'href',
          whatsappUrl('Hello SendAm, I want to send money to Nigeria')
        );
        expect(cta.getAttribute('href')).toContain(
          'text=Hello%20SendAm%2C%20I%20want%20to%20send%20money%20to%20Nigeria'
        );
      });

      it('encodes localized greeting for Ghana corridor', async () => {
        const { ConfiguredCtaBand, whatsappUrl } = await loadConfigured();
        render(<ConfiguredCtaBand corridor="us-gh" />);
        const cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute(
          'href',
          whatsappUrl('Hello SendAm, I want to send money to Ghana')
        );
      });

      it('encodes localized greeting when corridor object is passed', async () => {
        const { ConfiguredCtaBand, whatsappUrl } = await loadConfigured();
        render(<ConfiguredCtaBand corridor={{ to: { country: 'Kenya', name: 'Nairobi, KE' } }} />);
        const cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute(
          'href',
          whatsappUrl('Hello SendAm, I want to send money to Kenya')
        );
      });

      it('encodes localized greeting when country name string is passed', async () => {
        const { ConfiguredCtaBand, whatsappUrl } = await loadConfigured();
        render(<ConfiguredCtaBand corridor="Rwanda" />);
        const cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute(
          'href',
          whatsappUrl('Hello SendAm, I want to send money to Rwanda')
        );
      });

      it('falls back to "create wallet" when corridor is null, empty string, or whitespace', async () => {
        const { ConfiguredCtaBand, whatsappUrl } = await loadConfigured();
        const { rerender } = render(<ConfiguredCtaBand corridor={null} />);
        let cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute('href', whatsappUrl('create wallet'));

        rerender(<ConfiguredCtaBand corridor="" />);
        cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute('href', whatsappUrl('create wallet'));

        rerender(<ConfiguredCtaBand corridor="   " />);
        cta = screen.getByRole('link', { name: 'Start on WhatsApp' });
        expect(cta).toHaveAttribute('href', whatsappUrl('create wallet'));
      });
    });
  });
});
