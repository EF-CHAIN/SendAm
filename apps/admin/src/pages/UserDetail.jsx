import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { getAdminUser } from '@/lib/adminApi';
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

export default function UserDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [state, setState] = useState({ id: null, user: null, error: null, notFound: false });

  useEffect(() => {
    let active = true;
    getAdminUser(id)
      .then((res) => {
        if (!active) return;
        const data = res?.data || null;
        setState({ id, user: data, error: null, notFound: !data });
      })
      .catch((err) => {
        if (!active) return;
        if (err?.response?.status === 404) {
          setState({ id, user: null, error: null, notFound: true });
        } else {
          setState({ id, user: null, error: normalizeError(err).userMessage, notFound: false });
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
          <h1 className="text-lg font-bold">User not found</h1>
          <p className="mt-1 text-sm text-gray-600">No user record matches this ID.</p>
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

  const user = state.user;
  const wallets = Array.isArray(user.wallets) ? user.wallets : [];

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
        <h1 className="text-xl sm:text-2xl font-bold">User Detail</h1>
      </div>

      <section className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
        <div className="px-4 py-3 bg-gray-50 border-b border-gray-200">
          <h2 className="text-sm font-semibold text-gray-700">Profile</h2>
        </div>
        <dl className="divide-y divide-gray-100 px-4">
          <Field label="ID" value={user._id || user.id} mono />
          <Field label="Phone" value={user.phoneNumber} mono />
          <Field label="WhatsApp Name" value={user.whatsappName} />
          <Field label="Status" value={user.deactivatedAt ? 'Deactivated' : 'Active'} />
          <Field label="Created At" value={formatDate(user.createdAt)} />
        </dl>
      </section>

      <section className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
        <div className="px-4 py-3 bg-gray-50 border-b border-gray-200">
          <h2 className="text-sm font-semibold text-gray-700">Wallets ({wallets.length})</h2>
        </div>
        {wallets.length === 0 ? (
          <p className="px-4 py-6 text-sm text-gray-500">No wallets associated with this user.</p>
        ) : (
          <ul className="divide-y divide-gray-100 px-4">
            {wallets.map((w) => {
              const wid = w._id || w.id;
              return (
                <li key={wid || w.publicKey} className="py-3 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <div className="min-w-0">
                    {wid ? (
                      <Link to={`/wallets/${wid}`} className="font-mono text-primary hover:underline break-all">
                        {w.publicKey}
                      </Link>
                    ) : (
                      <span className="font-mono break-all">{w.publicKey}</span>
                    )}
                    <p className="text-xs text-gray-500 capitalize mt-0.5">{w.chain || 'stellar'} · {w.network}</p>
                  </div>
                  <div className="flex items-center gap-3 text-xs text-gray-600">
                    {w.fundingState && <span>Funding: {w.fundingState}</span>}
                    {w.trustlineState && <span>Trustline: {w.trustlineState}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
