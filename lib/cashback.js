// Trader cashback (counting only). Cashback = a share of the Saturn fee that the treasury actually received on an
// on-chain-verified trade (events/{sig}.treasuryLamportsDelta with feeVerified). Nothing is taken from client values or volume.
// Payouts stay disabled: this module only works out what traders have earned so far.
export const CASHBACK_BPS_DEFAULT = 2500; // 25% of the fee Saturn charged (the fee is 1% of the trade, so 0.25% of the trade)
export const cashbackBps = (env = {}) => {
  const n = Number(env.SATURN_CASHBACK_BPS);
  return Number.isInteger(n) && n >= 0 && n <= 5000 ? n : CASHBACK_BPS_DEFAULT;
};
const big = x => { try { return BigInt(x ?? 0); } catch { return 0n; } };
const abs = x => (x < 0n ? -x : x);
export const cashbackOf = (feeLamports, bps) => { const f = big(feeLamports); return f > 0n ? (f * BigInt(bps)) / 10000n : 0n; };
// events: trade events of ONE wallet (or any set). Returns lamports as strings.
export function cashbackFromEvents(events, bps) {
  let earned = 0n, volume = 0n, trades = 0, fees = 0n;
  for (const e of events || []) {
    if (!e || e.type !== 'trade' || !e.feeVerified) continue;
    const f = big(e.treasuryLamportsDelta); if (f <= 0n) continue;
    trades++; fees += f; volume += abs(big(e.solDelta)); earned += cashbackOf(f, bps);
  }
  return { earned: earned.toString(), fees: fees.toString(), volume: volume.toString(), trades };
}
