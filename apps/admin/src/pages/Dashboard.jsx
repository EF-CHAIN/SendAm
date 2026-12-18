import { useState, useEffect, useCallback } from 'react';
import { getAdminStats } from '@/lib/adminApi';
import StatCard from '@/components/StatCard';
import CorridorChart from '@/components/CorridorChart';
import LiveActivityTicker from '@/components/LiveActivityTicker';
import Loader from '@shared/Loader';
import { normalizeError } from '@shared/normalizeError.js';
import { Users, Wallet, ArrowRightLeft, CheckCircle2, XCircle, FileSearch } from 'lucide-react';

export default function Dashboard() {
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // retryCount is incremented by the retry button to trigger a re-fetch via
  // the effect dependency. Safe: incrementing doesn't mutate data.
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let active = true;
    const fetchStats = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await getAdminStats();
        if (active) setStats(res.data);
      } catch (err) {
        // normalizeError ensures raw error.message / stack never reaches the UI
        if (active) setError(normalizeError(err).userMessage);
      } finally {
        if (active) setLoading(false);
      }
    };
    fetchStats();
    return () => { active = false; };
  }, [retryCount]);

  const handleRetry = useCallback(() => setRetryCount((c) => c + 1), []);

  // Offline mock mode is the only place invented activity and chart data may appear.
  const isDemo = import.meta.env.VITE_USE_MSW === 'true' && import.meta.env.DEV;

  if (loading) return <div className="flex justify-center py-20"><Loader size={32} /></div>;
  if (error) return (
    <div className="text-red-500 p-4 bg-red-50 rounded-lg flex items-center justify-between gap-4" role="alert">
      <span>{error}</span>
      <button
        type="button"
        onClick={handleRetry}
        className="text-sm font-medium underline shrink-0"
      >
        Try Again
      </button>
    </div>
  );

  return (
    <div className="min-w-0">
      <h1 className="text-xl sm:text-2xl font-bold mb-6 sm:mb-8">Dashboard Overview</h1>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 sm:gap-6">
        <StatCard title="Total Users" value={stats?.totalUsers || 0} icon={Users} colorClass="text-blue-500" />
        <StatCard title="Managed Wallets" value={stats?.totalWallets || 0} icon={Wallet} colorClass="text-purple-500" />
        <StatCard title="All Transactions" value={stats?.totalTransactions || 0} icon={ArrowRightLeft} colorClass="text-gray-600" />
        <StatCard title="Successful Txs" value={stats?.successfulTransactions || 0} icon={CheckCircle2} colorClass="text-green-500" />
        <StatCard title="Failed Txs" value={stats?.failedTransactions || 0} icon={XCircle} colorClass="text-red-500" />
        <StatCard title="Pending Txs" value={stats?.pendingTransactions || 0} icon={ArrowRightLeft} colorClass="text-amber-500" />
        <StatCard title="Pending KYC" value={stats?.pendingKyc || 0} icon={FileSearch} colorClass="text-indigo-500" />
      </div>

      {/* Live Transaction Stream Ticker (Closes #766) */}
      <div className="mt-8 sm:mt-10">
        <LiveActivityTicker isSimulated={isDemo} />
      </div>

      {/* Financial Canvas Chart Suite (Closes #586) */}
      <div className="mt-8 sm:mt-10">
        <CorridorChart data={stats?.corridorAnalytics} demo={isDemo} />
      </div>

      {Array.isArray(stats?.balances) && stats.balances.length > 0 && (
        <div className="mt-8 sm:mt-12 bg-white dark:bg-slate-900 p-5 sm:p-8 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-x-auto">
          <h2 className="text-lg font-bold mb-4 text-slate-900 dark:text-slate-100">Settled Volume by Asset</h2>
          <table className="w-full text-sm min-w-[480px]">
            <thead>
              <tr className="text-left text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-slate-800">
                <th className="py-2 pr-4 font-medium">Asset</th>
                <th className="py-2 pr-4 font-medium">Amount</th>
                <th className="py-2 pr-4 font-medium">{stats.balances[0].baseCurrency} equivalent</th>
                <th className="py-2 font-medium">Rate source</th>
              </tr>
            </thead>
            <tbody>
              {stats.balances.map((row) => (
                <tr key={row.asset} className="border-b border-gray-50 dark:border-slate-800/60 last:border-0 text-slate-800 dark:text-slate-200">
                  <td className="py-2 pr-4 font-medium">{row.asset}</td>
                  <td className="py-2 pr-4">{Number(row.amount).toLocaleString(undefined, { minimumFractionDigits: row.precision ?? 2, maximumFractionDigits: row.precision ?? 2 })}</td>
                  <td className="py-2 pr-4">
                    {row.baseAmount != null
                      ? Number(row.baseAmount).toLocaleString(undefined, { style: 'currency', currency: row.baseCurrency })
                      : <span className="text-gray-400">unavailable</span>}
                  </td>
                  <td className="py-2 text-gray-500 dark:text-gray-400">{row.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-8 sm:mt-12 bg-white dark:bg-slate-900 p-5 sm:p-8 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm">
        <h2 className="text-lg font-bold mb-4 text-slate-900 dark:text-slate-100">Welcome to SendAm Admin</h2>
        <p className="text-gray-600 dark:text-gray-300 leading-relaxed max-w-3xl">
          This dashboard monitors the SendAm architecture: direct-custody wallets, payment orchestration, KYC, audit logs, and system health. All payments settle on Stellar.
        </p>
      </div>
    </div>
  );
}
