const { formatUnits, parseUnits } = require('../utils/money');

const PRECISION = 7;

const nativeBalance = (account, { feeStroops, baseReserveStroops, additionalSubentries = 0, buffer = '0' }) => {
  const native = account.balances.find((balance) => balance.asset_type === 'native');
  const total = parseUnits(native?.balance ?? '0', PRECISION);
  // Reserves this account pays for: its own two base entries and its
  // subentries, plus what it sponsors for others, minus what others sponsor
  // for it. On the ledger that is never below zero. If a response ever says
  // otherwise, count it as zero: a negative count would turn into a negative
  // requirement and report more XLM as spendable than the account holds.
  const held = 2 + (account.subentry_count ?? 0) + (account.num_sponsoring ?? 0)
    - (account.num_sponsored ?? 0);
  const entries = Math.max(0, held) + additionalSubentries;
  const required = BigInt(entries) * BigInt(baseReserveStroops) + BigInt(feeStroops)
    + parseUnits(native?.selling_liabilities ?? '0', PRECISION) + parseUnits(buffer, PRECISION);
  const available = total - required;
  return { total, required, available, spendable: formatUnits(available > 0n ? available : 0n, PRECISION) };
};

module.exports = { nativeBalance, PRECISION };
