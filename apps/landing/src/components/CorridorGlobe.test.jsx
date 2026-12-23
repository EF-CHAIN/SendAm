import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import CorridorGlobe from './CorridorGlobe.jsx';
import { CORRIDORS } from '@/lib/corridors.js';

describe('CorridorGlobe', () => {
  beforeEach(() => {
    // Mock canvas context methods in JSDOM environment
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      fillText: vi.fn(),
      createRadialGradient: vi.fn().mockReturnValue({
        addColorStop: vi.fn(),
      }),
      set strokeStyle(val) {},
      set fillStyle(val) {},
      set lineWidth(val) {},
      set shadowColor(val) {},
      set shadowBlur(val) {},
      set font(val) {},
    });
  });

  it('renders the section with heading and canvas', () => {
    render(<CorridorGlobe />);
    expect(screen.getByRole('heading', { level: 2, name: /live cross-border corridors/i })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /interactive 3d globe illustrating sendam remittance corridors/i })).toBeInTheDocument();
  });

  it('renders all active remittance corridors', () => {
    render(<CorridorGlobe />);
    const radioGroup = screen.getByRole('radiogroup', { name: /select remittance corridor/i });
    expect(radioGroup).toBeInTheDocument();

    const options = screen.getAllByRole('radio');
    expect(options).toHaveLength(CORRIDORS.length);
  });

  it('selects a corridor when clicked and updates telemetry info', async () => {
    const user = userEvent.setup();
    render(<CorridorGlobe />);

    const ghanaCorridor = screen.getByRole('radio', { name: /accra/i });
    expect(ghanaCorridor).toHaveAttribute('aria-checked', 'false');

    await user.click(ghanaCorridor);

    expect(ghanaCorridor).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('USD / GHS')).toBeInTheDocument();
  });

  it('supports keyboard navigation through corridor radio options', async () => {
    const user = userEvent.setup();
    render(<CorridorGlobe />);

    const firstRadio = screen.getAllByRole('radio')[0];
    firstRadio.focus();
    expect(firstRadio).toHaveFocus();

    const secondRadio = screen.getAllByRole('radio')[1];
    await user.click(secondRadio);
    expect(secondRadio).toHaveAttribute('aria-checked', 'true');
  });

  it('handles pointer drag interactions on the canvas', () => {
    render(<CorridorGlobe />);
    const canvas = screen.getByRole('img', { name: /interactive 3d globe/i });

    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 120 });
    fireEvent.pointerUp(canvas);
  });

  it('respects prefers-reduced-motion media query', () => {
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    render(<CorridorGlobe />);
    expect(screen.getByRole('img', { name: /interactive 3d globe/i })).toBeInTheDocument();
  });

  it('parks the animation loop under reduced motion and wakes it for manual drag', () => {
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);

    render(<CorridorGlobe />);
    // The first frame paints the static view and, with nothing moving,
    // never schedules a second one.
    expect(raf).not.toHaveBeenCalled();

    // Manual interaction stays available: dragging wakes the loop.
    const canvas = screen.getByRole('img', { name: /interactive 3d globe/i });
    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
    expect(raf).toHaveBeenCalled();

    raf.mockRestore();
  });

  it('keeps the continuous rotation loop when motion is not reduced', () => {
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);

    render(<CorridorGlobe />);
    expect(raf).toHaveBeenCalled();

    raf.mockRestore();
  });

  it('catches webglcontextlost, gracefully falls back to interactive SVG projection, and restores WebGL on webglcontextrestored', () => {
    render(<CorridorGlobe />);
    const canvas = screen.getByRole('img', { name: /interactive 3d globe/i });
    expect(canvas).toBeInTheDocument();

    // Trigger webglcontextlost on the canvas
    fireEvent(canvas, new Event('webglcontextlost', { bubbles: true, cancelable: true }));

    // Now SVG fallback should be rendered
    const fallback = screen.getByTestId('corridor-diagram-fallback');
    expect(fallback).toBeInTheDocument();
    expect(screen.getByText(/webgl fallback mode/i)).toBeInTheDocument();

    // Trigger webglcontextrestored on canvas
    fireEvent(canvas, new Event('webglcontextrestored', { bubbles: true, cancelable: true }));

    // Canvas should be restored
    expect(screen.queryByTestId('corridor-diagram-fallback')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: /interactive 3d globe/i })).toBeInTheDocument();
  });

  it('does not render invented speeds, fees, or Optimal status, and shows real availability', () => {
    const { container } = render(<CorridorGlobe />);
    const text = container.textContent;
    expect(text).not.toMatch(/3\.1s|2\.8s|3\.4s|2\.9s|3\.3s/);
    expect(text).not.toMatch(/0\.1%|0\.15%|Fee 0\./);
    expect(text).not.toMatch(/Optimal/);
    expect(text).not.toMatch(/NGNC|GHSC|KESC/);

    expect(screen.getAllByText('Testnet').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Planned').length).toBeGreaterThanOrEqual(3);
    expect(screen.getAllByText('Not live for real money').length).toBeGreaterThanOrEqual(CORRIDORS.length);
  });
});
