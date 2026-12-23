import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import ErrorBoundary from './ErrorBoundary.jsx';
import ErrorFallback from './ErrorFallback.jsx';

function Boom({ shouldThrow = true, message = 'Render explosion' }) {
  if (shouldThrow) {
    throw new Error(message);
  }
  return <div data-testid="healthy-child">All systems operational</div>;
}

describe('ErrorBoundary', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('renders children when no error is thrown', () => {
    render(
      <ErrorBoundary>
        <Boom shouldThrow={false} />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId('healthy-child').textContent).toBe(
      'All systems operational',
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('catches render errors and displays ErrorFallback with role="alert"', () => {
    render(
      <ErrorBoundary>
        <Boom message="Unexpected failure" />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toBeTruthy();
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByRole('button', { name: /try again/i })).toBeTruthy();
  });

  it('invokes onError callback with normalized error and errorInfo', () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary onError={onError}>
        <Boom message="Telemetry test error" />
      </ErrorBoundary>,
    );

    expect(onError).toHaveBeenCalledTimes(1);
    const [normalized, errorInfo] = onError.mock.calls[0];
    expect(normalized).toHaveProperty('category');
    expect(normalized).toHaveProperty('correlationId');
    expect(errorInfo).toHaveProperty('componentStack');
  });

  it('resets error state when Try again is clicked and re-renders children', () => {
    let shouldThrow = true;
    function Recoverable() {
      if (shouldThrow) {
        throw new Error('Transient render error');
      }
      return <div data-testid="recovered">Recovered successfully</div>;
    }

    render(
      <ErrorBoundary>
        <Recoverable />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('recovered').textContent).toBe(
      'Recovered successfully',
    );
  });

  it('supports custom fallback render prop with normalized error and onReset', () => {
    const customFallback = vi.fn(({ normalized, onReset }) => (
      <div role="alert">
        <span data-testid="custom-cat">{normalized.category}</span>
        <button type="button" onClick={onReset}>
          Custom Reset
        </button>
      </div>
    ));

    let shouldThrow = true;
    function Flaky() {
      if (shouldThrow) throw new Error('Custom fallback error');
      return <p>Back online</p>;
    }

    render(
      <ErrorBoundary fallback={customFallback}>
        <Flaky />
      </ErrorBoundary>,
    );

    expect(customFallback).toHaveBeenCalled();
    expect(screen.getByTestId('custom-cat')).toBeTruthy();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: 'Custom Reset' }));
    expect(screen.getByText('Back online')).toBeTruthy();
  });

  it('hides technical error details in production mode', () => {
    vi.stubEnv('NODE_ENV', 'production');

    render(
      <ErrorBoundary>
        <Boom message="Sensitive internal stack trace" />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Technical Details')).toBeNull();
    expect(screen.queryByText(/Sensitive internal stack trace/i)).toBeNull();
  });

  it('redacts sensitive tokens in technical diagnostics in non-production mode', () => {
    vi.stubEnv('NODE_ENV', 'test');

    render(
      <ErrorBoundary>
        <Boom message="Failed with Bearer secret_token_123 and email user@example.com" />
      </ErrorBoundary>,
    );

    const summary = screen.getByText('Technical Details');
    expect(summary).toBeTruthy();
    const details = summary.closest('details');
    details.open = true;
    fireEvent(details, new Event('toggle'));

    const pre = screen.getByLabelText('Error details');
    expect(pre.textContent).toContain('Bearer [REDACTED]');
    expect(pre.textContent).not.toContain('secret_token_123');
    expect(pre.textContent).not.toContain('user@example.com');
  });
});

describe('ErrorFallback', () => {
  it('renders admin variant navigation links', () => {
    const onReset = vi.fn();
    render(<ErrorFallback variant="admin" onReset={onReset} />);

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(
      screen.getByRole('link', { name: /go to dashboard/i }).getAttribute('href'),
    ).toBe('/');
    expect(
      screen.getByRole('link', { name: /sign in again/i }).getAttribute('href'),
    ).toBe('/login');

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('renders landing variant without sign-in link', () => {
    render(<ErrorFallback variant="landing" onReset={vi.fn()} />);

    expect(
      screen.getByRole('link', { name: /go home/i }).getAttribute('href'),
    ).toBe('/');
    expect(screen.queryByRole('link', { name: /sign in again/i })).toBeNull();
  });

  it('omits Technical Details when diagnostics is empty', () => {
    render(<ErrorFallback variant="landing" onReset={vi.fn()} diagnostics="" />);

    expect(screen.queryByText('Technical Details')).toBeNull();
  });
});
