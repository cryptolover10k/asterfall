// Asterfall verdict logic — pure, deterministic, no I/O.
// Every input is a real measured value or null (unavailable). Nulls never
// become invented numbers: the verdict says what it could not check.

export const FEE_DENOMINATOR = 1_000_000_000n;

/**
 * Current base fee for a DBC fee scheduler.
 * baseFee: { cliffFeeNumerator, firstFactor (numberOfPeriod),
 *            secondFactor (periodFrequency), thirdFactor (reductionFactor),
 *            baseFeeMode (0 linear, 1 exponential, 2 rate limiter) }
 * elapsed: currentPoint - activationPoint, in slots or seconds per config.
 * Returns { feeNowPct, feeStartPct, feeEndPct, decaying, periodsElapsed,
 *           periodsTotal, pointsToFloor } where pointsToFloor is in the
 * same unit as elapsed (slots or seconds), or null when not decaying.
 */
export function currentFee(baseFee, elapsed) {
  const cliff = Number(baseFee.cliffFeeNumerator);
  const periodsTotal = Number(baseFee.firstFactor) || 0;
  const periodFrequency = Number(baseFee.secondFactor) || 0;
  const reduction = Number(baseFee.thirdFactor) || 0;
  const mode = Number(baseFee.baseFeeMode) || 0;
  const pct = (numerator) => (numerator / Number(FEE_DENOMINATOR)) * 100;

  const feeAt = (periods) => {
    if (mode === 0) return Math.max(0, cliff - periods * reduction);
    if (mode === 1) return cliff * Math.pow(1 - reduction / 10_000, periods);
    return cliff; // rate limiter: fee depends on trade size, not time
  };

  let periodsElapsed = 0;
  if (periodFrequency > 0 && elapsed > 0) {
    periodsElapsed = Math.min(periodsTotal, Math.floor(elapsed / periodFrequency));
  }
  const feeNowPct = pct(feeAt(periodsElapsed));
  const feeEndPct = pct(feeAt(periodsTotal));
  const decaying = mode !== 2 && periodsElapsed < periodsTotal && feeNowPct > feeEndPct + 0.001;
  const pointsToFloor = decaying
    ? periodsTotal * periodFrequency - Math.max(0, elapsed)
    : null;
  return {
    feeNowPct,
    feeStartPct: pct(cliff),
    feeEndPct,
    decaying,
    periodsElapsed,
    periodsTotal,
    pointsToFloor,
    mode,
  };
}

/**
 * Decide the verdict.
 * input: {
 *   migrated: boolean,
 *   progressPct: number,          // quoteReserve / migrationQuoteThreshold * 100
 *   fee: currentFee(...) result,
 *   top10Pct: number|null,        // share of supply, pool vault excluded
 *   largestPct: number|null,
 *   creatorHoldingPct: number|null,
 *   devSells: number|null,        // creator sells seen by the trade index
 *   ageMinutes: number|null,
 *   buysH1: number|null, sellsH1: number|null,
 * }
 * Returns { state: 'graduation'|'wait'|'burnout', title, why, flags[] }
 * flags: { level: 'good'|'warn'|'bad'|'unknown', text }
 */
export function decideVerdict(input) {
  const {
    migrated, progressPct, fee, top10Pct, largestPct,
    creatorHoldingPct, devSells, ageMinutes, buysH1, sellsH1,
  } = input;
  const flags = [];
  const add = (level, text) => flags.push({ level, text });

  if (migrated) {
    add('good', 'Curve complete — this launch already migrated off the bonding curve.');
    return {
      state: 'graduation',
      title: 'Already graduated',
      why: 'The bonding curve filled and the token migrated to a DAMM pool. Asterfall only judges launches still on the curve.',
      flags,
    };
  }

  // --- concentration ---
  let concentrationBad = false;
  if (top10Pct == null) {
    add('unknown', 'Holder concentration could not be read from the public RPC for this check.');
  } else if (top10Pct >= 60) {
    concentrationBad = true;
    add('bad', `Top 10 holders control ${top10Pct.toFixed(0)}% of supply (pool vault excluded).`);
  } else if (top10Pct >= 40) {
    add('warn', `Top 10 holders control ${top10Pct.toFixed(0)}% of supply — concentrated for a young launch.`);
  } else {
    add('good', `Top 10 holders control ${top10Pct.toFixed(0)}% of supply — spread wider than most young launches.`);
  }
  if (largestPct != null && largestPct >= 35) {
    concentrationBad = true;
    add('bad', `One wallet holds ${largestPct.toFixed(0)}% of supply.`);
  } else if (largestPct != null && largestPct >= 20) {
    add('warn', `The largest single wallet holds ${largestPct.toFixed(0)}% of supply.`);
  }

  // --- creator ---
  let creatorBad = false;
  if (devSells != null && devSells > 0 && (creatorHoldingPct == null || creatorHoldingPct < 0.1)) {
    creatorBad = progressPct < 50;
    add(creatorBad ? 'bad' : 'warn',
      `The creator wallet has sold (${devSells} sell${devSells === 1 ? '' : 's'} in the trade index) and now holds almost nothing.`);
  } else if (creatorHoldingPct != null && creatorHoldingPct >= 0.5) {
    add('good', `Creator still holds ${creatorHoldingPct.toFixed(1)}% of supply.`);
  } else if (creatorHoldingPct != null) {
    add('warn', 'Creator holds almost none of the supply — common, but there is no skin in the game to read.');
  } else {
    add('unknown', 'Creator holding could not be read for this check.');
  }

  // --- fee trap ---
  const feeTrap = fee.feeNowPct >= 5 && fee.decaying && fee.feeEndPct <= fee.feeNowPct / 3;
  const feeHigh = fee.feeNowPct >= 20;
  if (feeTrap || feeHigh) {
    add('warn', `Buying now pays a ${fee.feeNowPct.toFixed(1)}% base fee that decays toward ${fee.feeEndPct.toFixed(2)}%.`);
  } else if (fee.feeNowPct >= 5) {
    add('warn', `Base fee right now is ${fee.feeNowPct.toFixed(1)}% — high for a curve buy.`);
  } else {
    add('good', `Base fee right now is ${fee.feeNowPct.toFixed(2)}%${fee.decaying ? ' and still decaying' : ''}.`);
  }

  // --- momentum / stall ---
  const stalled = ageMinutes != null && ageMinutes > 360 && progressPct < 10;
  if (stalled) {
    add('bad', `Only ${progressPct.toFixed(0)}% to graduation after ${ageMinutes > 2880 ? Math.round(ageMinutes / 1440) + ' days' : Math.round(ageMinutes / 60) + ' hours'} — the curve has stalled.`);
  }
  if (buysH1 != null && sellsH1 != null && buysH1 + sellsH1 >= 20) {
    if (sellsH1 > buysH1 * 1.5) add('warn', `Sellers are winning the last hour (${sellsH1} sells vs ${buysH1} buys).`);
    else if (buysH1 > sellsH1 * 1.5) add('good', `Buyers are winning the last hour (${buysH1} buys vs ${sellsH1} sells).`);
  }

  // --- decide ---
  if (concentrationBad || creatorBad || stalled) {
    return {
      state: 'burnout',
      title: 'Burnout risk — walk away',
      why: 'The shape of this launch matches launches that die on the curve: ' +
        flags.filter((f) => f.level === 'bad').map((f) => f.text.replace(/\.$/, '').toLowerCase()).join('; ') + '.',
      flags,
    };
  }
  if (feeTrap || feeHigh) {
    return {
      state: 'wait',
      title: 'Wait — the fee is still decaying',
      why: `The curve itself is ${progressPct >= 50 ? 'healthy' : 'still young'}, but buying now pays a ${fee.feeNowPct.toFixed(1)}% early-launch fee. The same buy costs less once the fee finishes decaying toward ${fee.feeEndPct.toFixed(2)}%.`,
      flags,
    };
  }
  if (progressPct >= 75) {
    return {
      state: 'graduation',
      title: 'On track to graduate',
      why: `The quote reserve is ${progressPct.toFixed(0)}% of the way to the migration threshold, the fee has settled, and no concentration or creator red flag showed up in this check.`,
      flags,
    };
  }
  if (progressPct >= 50 && !flags.some((f) => f.level === 'warn')) {
    return {
      state: 'graduation',
      title: 'On track to graduate',
      why: `Past halfway to the migration threshold (${progressPct.toFixed(0)}%) with a settled fee and no red flags in this check.`,
      flags,
    };
  }
  return {
    state: 'wait',
    title: 'Wait — not proven yet',
    why: `Only ${progressPct.toFixed(0)}% of the way to graduation. Nothing fatal showed up, but the curve has not proven it can fill. Check again as it grows.`,
    flags,
  };
}
