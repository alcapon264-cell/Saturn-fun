// Saturn fee structure (counting only; no payout is made by this module).
//   Fee charged to the trader : FEE_BPS      (130 = 1.30% of the trade)
//   Trader cashback           : CASHBACK_BPS (30  = 0.30% of the trade)
//   Referrer share            : REFERRAL_BPS (20  = 0.20% of the trade, only when the trader was referred)
// Shares are taken as a FRACTION OF THE FEE THAT THE TREASURY ACTUALLY RECEIVED on an on-chain-verified trade
// (events/{sig}: treasuryLamportsDelta / treasuryTokenDeltas[wSOL] with feeVerified). So Saturn can never owe more than it collected,
// and a trade made under an older, lower fee earns proportionally less. Nothing here reads client values or raw volume.
export const FEE_BPS_DEFAULT = 130, CASHBACK_BPS_DEFAULT = 30, REFERRAL_BPS_DEFAULT = 20;
export const WSOL = 'So11111111111111111111111111111111111111112';
const int = (v, d, lo, hi) => { const n = Number(v); return v !== undefined && v !== '' && Number.isInteger(n) && n >= lo && n <= hi ? n : d; };
export function rates(env = {}) {
  const fee = int(env.SATURN_FEE_BPS, FEE_BPS_DEFAULT, 1, 1000);
  let cb = int(env.SATURN_CASHBACK_BPS, CASHBACK_BPS_DEFAULT, 0, 1000), rf = int(env.SATURN_REFERRAL_BPS, REFERRAL_BPS_DEFAULT, 0, 1000);
  if (cb + rf >= fee) { cb = CASHBACK_BPS_DEFAULT; rf = REFERRAL_BPS_DEFAULT; } // never pay out the whole fee
  return { feeBps: fee, cashbackBps: cb, referralBps: rf };
}
export const cashbackBps = env => rates(env).cashbackBps; // kept for older callers
const big = x => { try { return BigInt(x ?? 0); } catch { return 0n; } };
const abs = x => (x < 0n ? -x : x);
// fee in lamports the treasury received on one verified trade event (native SOL + wrapped SOL), or 0n
export function feeOf(e) {
  if (!e || e.type !== 'trade' || !e.feeVerified) return 0n;
  let f = big(e.treasuryLamportsDelta); if (f < 0n) f = 0n;
  const w = big(e.treasuryTokenDeltas && e.treasuryTokenDeltas[WSOL]); if (w > 0n) f += w;
  return f;
}
// share = fee * shareBps / feeBps
export const shareOf = (feeLamports, shareBps, feeBps) => { const f = big(feeLamports); return f > 0n && feeBps > 0 ? (f * BigInt(shareBps)) / BigInt(feeBps) : 0n; };
export const cashbackOf = (fee, bps, feeBps = FEE_BPS_DEFAULT) => shareOf(fee, bps, feeBps);
// events: trade events (optionally only those at/after `since`, ms). kind: 'cashback' | 'referral'
export function accrue(events, r, kind = 'cashback', since = 0) {
  const bps = kind === 'referral' ? r.referralBps : r.cashbackBps;
  let earned = 0n, volume = 0n, trades = 0, fees = 0n;
  for (const e of events || []) {
    const f = feeOf(e); if (f <= 0n) continue;
    if (since && !((Number(e.recordedAt) || Number(e.blockTime) || 0) >= since)) continue;
    trades++; fees += f; volume += abs(big(e.solDelta)); earned += shareOf(f, bps, r.feeBps);
  }
  return { earned: earned.toString(), fees: fees.toString(), volume: volume.toString(), trades };
}
export const cashbackFromEvents = (events, bpsOrRates) => accrue(events, typeof bpsOrRates === 'object' ? bpsOrRates : { ...rates(), cashbackBps: bpsOrRates }, 'cashback');
