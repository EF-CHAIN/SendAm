import { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, MessageCircle } from 'lucide-react';
import { CORRIDOR_AVAILABILITY, getCorridor } from '@/lib/corridorAvailability.js';
import { whatsappUrl } from '@/lib/links.js';
import NotFound from './NotFound.jsx';

/** A place name as it reads in a sentence: "the United Kingdom", but "Nigeria". */
const country = (hub) => (/^(United|European) /.test(hub.country) ? `the ${hub.country}` : hub.country);

/** Sets the document title and meta description while mounted, restoring the previous ones. */
function useDocumentMeta(title, description) {
  useEffect(() => {
    if (!title) return undefined;
    const previousTitle = document.title;
    let meta = document.querySelector('meta[name="description"]');
    const created = !meta;
    if (!meta) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'description');
      document.head.appendChild(meta);
    }
    const previousDescription = meta.getAttribute('content');
    document.title = title;
    meta.setAttribute('content', description);
    return () => {
      document.title = previousTitle;
      if (created) meta.remove();
      else meta.setAttribute('content', previousDescription ?? '');
    };
  }, [title, description]);
}

/**
 * One page per corridor (`/corridors/:id`): the currency pair, its honest availability, how a
 * transfer works, and what the recipient receives. It makes no speed, fee or uptime claims.
 */
export default function Corridor() {
  const { id } = useParams();
  const corridor = getCorridor(id);
  const from = corridor && country(corridor.from);
  const to = corridor && country(corridor.to);

  useDocumentMeta(
    corridor && `Send money from ${from} to ${to} (${corridor.pair}) | SendAm`,
    corridor &&
      `How sending money from ${from} to ${to} works with SendAm on WhatsApp: your recipient gets ${corridor.to.currency} in local currency through a payout partner.`,
  );

  if (!corridor) return <NotFound />;

  const availability = CORRIDOR_AVAILABILITY[corridor.availability] ?? CORRIDOR_AVAILABILITY.planned;

  return (
    <article className="container mx-auto max-w-3xl px-4 py-12 sm:py-16">
      <Link
        to="/#geo-corridors"
        className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft size={16} aria-hidden="true" />
        All corridors
      </Link>

      <header className="mt-6">
        <p className="text-sm font-semibold uppercase tracking-wider text-teal-700">{corridor.pair}</p>
        <h1 className="mt-2 text-3xl font-bold text-slate-900 sm:text-4xl">
          Send money from {from} to {to}
        </h1>
        <div
          className="mt-5 rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950"
          data-testid="corridor-availability"
        >
          <p className="font-semibold">Availability: {availability.label}</p>
          <p className="mt-1 text-sm">{availability.description}</p>
        </div>
      </header>

      <section className="mt-10" aria-labelledby="how-it-works">
        <h2 id="how-it-works" className="text-xl font-bold text-slate-900">
          How a transfer works
        </h2>
        <ol className="mt-4 list-decimal space-y-3 pl-6 text-slate-700">
          <li>Open SendAm in WhatsApp and set up your wallet with a few messages.</li>
          <li>
            Tell SendAm who to pay and how much, by text or voice note, for example &ldquo;send 50{' '}
            {corridor.from.currency} to Ada&rdquo;.
          </li>
          <li>
            SendAm shows you a quote: the rate, any fees, the recipient and the amount they will
            receive. Nothing moves until you confirm it.
          </li>
          <li>You confirm with your PIN, and the payment settles on the Stellar network.</li>
          <li>You get a receipt in the chat.</li>
        </ol>
      </section>

      <section className="mt-10" aria-labelledby="recipient-receives">
        <h2 id="recipient-receives" className="text-xl font-bold text-slate-900">
          What your recipient receives
        </h2>
        <p className="mt-4 text-slate-700">
          Your recipient in {to} receives {corridor.to.currency}, their local currency, paid out by
          a local payout partner. They do not need a crypto wallet and never handle crypto.
        </p>
      </section>

      <section className="mt-12 rounded-2xl bg-slate-900 p-6 text-center sm:p-8" aria-labelledby="start">
        <h2 id="start" className="text-xl font-bold text-white">
          Start in WhatsApp
        </h2>
        <p className="mt-2 text-slate-300">No app to install. Say hello to SendAm to begin.</p>
        <a
          href={whatsappUrl(`send money to ${to}`)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-6 inline-flex items-center justify-center gap-2 rounded-xl bg-primary px-6 py-3 font-semibold text-white hover:bg-whatsapp focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          <MessageCircle size={18} aria-hidden="true" />
          Chat with SendAm on WhatsApp
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </section>
    </article>
  );
}
