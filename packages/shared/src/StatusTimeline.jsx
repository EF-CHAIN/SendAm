import React from 'react';
import { CheckCircle2, Circle, CircleDot, XCircle } from 'lucide-react';
import { formatDate } from './formatDate.js';

/**
 * How each state reads and looks. The state is always given in words (visually hidden) and by an
 * icon, never by colour alone.
 */
const STATES = {
  complete: {
    text: 'Completed',
    Icon: CheckCircle2,
    icon: 'text-emerald-600 dark:text-emerald-400',
    label: 'text-gray-900 dark:text-slate-100',
  },
  current: {
    text: 'In progress',
    Icon: CircleDot,
    // The only animation; motion-safe keeps it off when prefers-reduced-motion is set.
    icon: 'text-blue-600 dark:text-blue-400 motion-safe:animate-pulse',
    label: 'font-semibold text-gray-900 dark:text-slate-100',
  },
  pending: {
    text: 'Not started',
    Icon: Circle,
    icon: 'text-gray-400 dark:text-slate-500',
    label: 'text-gray-600 dark:text-slate-400',
  },
  failed: {
    text: 'Failed',
    Icon: XCircle,
    icon: 'text-red-600 dark:text-red-400',
    label: 'text-red-700 dark:text-red-300',
  },
};

/**
 * StatusTimeline — a vertical, step-by-step status view shared by the admin transfer timeline and
 * the public track-a-transfer page.
 *
 * - Renders a semantic `<ol>`; the current step carries `aria-current="step"`.
 * - Each step states its status in visually hidden text and with an icon, never colour alone.
 * - An optional link per step opens in a new tab, says so to screen readers, and uses
 *   `rel="noopener noreferrer"`.
 * - Timestamps go through `formatDate`.
 * - Renders nothing when `steps` is empty.
 *
 * @param {object} props
 * @param {Array<{ id: string, label: string, state: 'complete' | 'current' | 'pending' | 'failed',
 *   timestamp?: string, description?: string, href?: string, hrefLabel?: string }>} props.steps
 * @param {string} [props.title] Heading shown above the list and used as its accessible name.
 * @param {string} [props.className]
 */
export default function StatusTimeline({ steps, title, className = '' }) {
  const titleId = React.useId();
  if (!Array.isArray(steps) || steps.length === 0) return null;

  return (
    <section className={className}>
      {title && (
        <h3 id={titleId} className="mb-3 text-sm font-semibold text-gray-900 dark:text-slate-100">
          {title}
        </h3>
      )}
      <ol className="relative" {...(title ? { 'aria-labelledby': titleId } : {})}>
        {steps.map((step, index) => {
          const look = STATES[step.state] || STATES.pending;
          const { Icon } = look;
          const last = index === steps.length - 1;
          return (
            <li
              key={step.id}
              className="relative flex gap-3 pb-5 last:pb-0"
              data-state={step.state}
              {...(step.state === 'current' ? { 'aria-current': 'step' } : {})}
            >
              {!last && (
                <span
                  aria-hidden="true"
                  className="absolute left-[11px] top-6 h-full w-px bg-gray-200 dark:bg-slate-700"
                />
              )}
              <Icon aria-hidden="true" className={`relative h-6 w-6 shrink-0 ${look.icon}`} />
              <div className="min-w-0">
                <p className={`text-sm ${look.label}`}>
                  {step.label}
                  <span className="sr-only">{`: ${look.text}`}</span>
                </p>
                {step.timestamp && (
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    <time dateTime={step.timestamp}>{formatDate(step.timestamp)}</time>
                  </p>
                )}
                {step.description && (
                  <p className="mt-1 text-sm text-gray-600 dark:text-slate-300">{step.description}</p>
                )}
                {step.href && (
                  <a
                    href={step.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1 inline-block text-sm text-blue-700 underline underline-offset-2 hover:text-blue-900 dark:text-blue-300 dark:hover:text-blue-200"
                  >
                    {step.hrefLabel || 'View details'}
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
