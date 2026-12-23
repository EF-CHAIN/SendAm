import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { getAdminWallet } from '@/lib/adminApi';
import { formatDate } from '@shared/formatDate';
import Loader from '@shared/Loader';
import { normalizeError } from '@shared/normalizeError.js';

const Field = ({ label, value, mono = false, children }) => (
  <div className="py-3 sm:grid sm:grid-cols-3 sm:gap-4">
    <dt className="text-sm font-medium text-gray-500">{label}</dt>
    <dd className={`mt-1 text-sm text-gray-900 sm:mt-0 sm:col-span-2 ${mono ? 'font-mono break-all' : ''}`}>
      {children ?? (value !== undefined && value !== null ? String(value) : <span className="text-gray-400">—</span>)}
    </dd>
  </div>
);

export default function WalletDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [state, setState] = useState({ id: null, wallet: null, error: null, notFound: false });

  useEffect(() => {
    let active = true;
    getAdminWallet(id)
      .then((res) => {
        if (!active) return;
        const data = res?.data || null;
        setState({ id, wallet: data, error: null, notFound: !data });
      })
      .catch((err) => {
        if (!active) return;
        if (err?.response?.status === 404) {
          setState({ id, wallet: null, error: null, notFound: true });
        } else {
          setState({ id, wallet: null, error: normalizeError(err).userMessage, notFound: false });
        }
      });
    return () => { active = false; };
  }, [id]);

  const loading = state.id !== id;

  if (loading) {
    return (
      <div className="flex justify-center py-20">
        <Loader size={32} />
      </div>
    );
  }

  if (state.notFound) {
    return (
      <div className="min-w-0">
        <button type="button" onClick={() => navigate(-1)} className="mb-4 text-sm text-primary hover:underline">
          ← Back
        </button>
        <div role="alert" className="rounded-xl border border-gray-200 bg-white p-6 text-gray-800">
          <h1 className="text-lg font-bold">Wallet not found</h1>
          <p className="mt-1 text-sm text-gray-600">No wallet record matches this ID.</p>
        </div>
      </div>
    );
  }

  if (state.error) {
    return (
      <div className="min-w-0">
        <button type="button" onClick={() => navigate(-1)} className="mb-4 text-sm text-primary hover:underline">
          ← Back
        </button>
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-700">
          {state.error}
        </div>
      </div>
    );
  }

  const wallet = state.wallet;
  const owner = wallet.userId && typeof wallet.userId === 'object' ? wallet.userId : null;
  const ownerId = owner?._id || owner?.id || (typeof wallet.userId === 'string' ? wallet.userId : null);

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex items-center gap-4">
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="text-sm text-primary hover:underline"
        >
          ← Back
        </button>
        <h1 className="text-xl sm:text-2xl font-bold">Wallet Detail</h1>
      </div>

      <section className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
        <div className="px-4 py-3 bg-gray-50 border-b border-gray-200">
          <h2 className="text-sm font-semibold text-gray-700">Wallet Information</h2>
        </div>
        <dl className="divide-y divide-gray-100 px-4">
          <Field label="ID" value={wallet._id || wallet.id} mono />
          <Field label="Public Key" value={wallet.publicKey} mono />
          <Field label="Chain" value={wallet.chain} />
          <Field label="Network" value={wallet.network} />
          <Field label="Funding State" value={wallet.fundingState} />
          <Field label="Trustline State" value={wallet.trustlineState} />
          <Field label="Owner Phone">
            {ownerId ? (
              <Link to={`/users/${ownerId}`} className="font-mono text-primary hover:underline">
                {owner?.phoneNumber || ownerId}
              </Link>
            ) : (
              <span className="font-mono">{owner?.phoneNumber || '—'}</span>
            )}
          </Field>
          <Field label="Created At" value={formatDate(wallet.createdAt)} />
        </dl>
      </section>
    </div>
  );
}
