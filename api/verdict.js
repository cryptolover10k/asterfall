// GET /api/verdict?mint=<baseMint>  (or ?pool=<poolAddress>)
// Devnet: ?network=devnet&mint=<baseMint>[&pool=<poolAddress>&name=&symbol=]
// reads the same on-chain state from devnet RPC (no mainnet enrichment
// sources exist there; holders are labelled unavailable, never invented).
// Verdict core is on-chain: official Meteora DBC SDK over RPC.
// Enrichment (labelled in the response): Meteora datapi identity lookup,
// DexScreener price/txns, RugCheck holders, DBC Flow dev-sell index.
// RPC endpoint: SOLANA_RPC_URL or HELIUS_RPC_URL env, else public mainnet.
// Works keyless with graceful partial verdicts; a Helius key pasted into
// Vercel env by Francis raises the rate ceiling. Never put keys in code.
import { createSolanaRpc, address } from '@solana/kit';
import {
  DynamicBondingCurveClient, getCurrentPoint, SwapMode,
} from '@meteora-ag/dynamic-bonding-curve-sdk';
import { currentFee, decideVerdict } from '../lib/verdict.js';

const RPC_URL = process.env.SOLANA_RPC_URL || process.env.HELIUS_RPC_URL
  || 'https://api.mainnet-beta.solana.com';
const POOL_AUTHORITY = 'FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM';
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const cache = new Map(); // key -> { at, body }
const CACHE_MS = 45_000;

async function fetchJson(url, ms = 12_000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function rpcCall(method, params) {
  const r = await fetch(RPC_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'RPC error');
  return j.result;
}

const solscan = {
  token: (a) => `https://solscan.io/token/${a}`,
  account: (a) => `https://solscan.io/account/${a}`,
  tx: (s) => `https://solscan.io/tx/${s}`,
};

export default async function handler(req, res) {
  const mint = (req.query.mint || '').trim();
  const poolParam = (req.query.pool || '').trim();
  if (!B58.test(mint) && !B58.test(poolParam)) {
    return res.status(400).json({ error: 'Paste a Solana token mint (or DBC pool address) to get a verdict.' });
  }
  const network = req.query.network === 'devnet' ? 'devnet' : 'mainnet';
  const cacheKey = `${network}:${mint || poolParam}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    res.setHeader('x-asterfall-cache', 'hit');
    return res.status(200).json(hit.body);
  }
  if (network === 'devnet') {
    return devnetVerdict(req, res, mint, poolParam, cacheKey);
  }

  const sources = [];
  const partial = [];
  try {
    // 1) mint -> pool identity (Meteora datapi, DexScreener fallback)
    let identity = null;
    if (poolParam) {
      identity = await fetchJson(`https://dbc.datapi.meteora.ag/pools/${poolParam}`).catch(() => null);
      if (identity) sources.push('Meteora DBC pool index (identity)');
    } else {
      const found = await fetchJson(
        `https://dbc.datapi.meteora.ag/pools?query=${encodeURIComponent(mint)}&page_size=5`,
      ).catch(() => null);
      identity = found?.data?.find((p) => p.token_x?.address === mint) || null;
      if (identity) sources.push('Meteora DBC pool index (identity)');
      if (!identity) {
        const pairs = await fetchJson(
          `https://api.dexscreener.com/token-pairs/v1/solana/${mint}`,
        ).catch(() => null);
        const pair = (Array.isArray(pairs) ? pairs : pairs?.pairs || [])
          .find((p) => p.dexId === 'meteoradbc');
        if (pair) {
          identity = { address: pair.pairAddress, token_x: { address: mint, name: pair.baseToken?.name, symbol: pair.baseToken?.symbol } };
          sources.push('DexScreener (pool lookup)');
        }
      }
    }
    if (!identity?.address) {
      return res.status(404).json({
        error: 'No Meteora DBC launch found for that mint. Asterfall only judges tokens launched on Meteora\'s Dynamic Bonding Curve.',
      });
    }
    const poolAddress = identity.address;
    const baseMint = identity.token_x?.address || mint;

    // 2) on-chain truth via official SDK
    const rpc = createSolanaRpc(RPC_URL);
    const client = new DynamicBondingCurveClient(rpc);
    const virtualPool = await client.state.getPool(address(poolAddress));
    if (!virtualPool) return res.status(404).json({ error: 'That pool account could not be read on-chain.' });
    const ps = virtualPool.poolState;
    const config = await client.state.getPoolConfig(ps.config);
    if (!config) return res.status(502).json({ error: 'Pool config could not be read on-chain. Try again in a minute.' });
    sources.push('Solana RPC + official Meteora DBC SDK (curve, reserve, fee config, creator)');

    const quoteDecimals = identity.token_y?.decimals ?? 9;
    const quoteSymbol = identity.token_y?.symbol || 'SOL';
    const reserve = Number(ps.quoteReserve) / 10 ** quoteDecimals;
    const threshold = Number(config.migrationQuoteThreshold) / 10 ** quoteDecimals;
    const progressPct = threshold > 0 ? Math.min(100, (reserve / threshold) * 100) : 0;
    const migrated = Number(ps.isMigrated) === 1 || Number(ps.migrationProgress) >= 3;

    // 3) current fee: swapQuote2 (protocol fee is separate from tradingFee;
    //    collectFeeMode 1 denominates fees in the output/base token)
    const currentPoint = await getCurrentPoint(rpc, config.activationType).catch(() => null);
    const elapsed = currentPoint != null
      ? Number(currentPoint) - Number(ps.activationPoint) : null;
    const scheduler = currentFee(config.poolFees.baseFee, elapsed ?? 0);
    let feeNowPct = scheduler.feeNowPct;
    let feeSource = 'fee config schedule';
    if (!migrated && currentPoint != null) {
      try {
        const amountIn = 10n ** BigInt(Math.max(0, quoteDecimals - 2)); // 0.01 quote units
        const quote = client.pool.swapQuote2({
          virtualPool, config, swapBaseForQuote: false,
          amountIn, slippageBps: 50, currentPoint, swapMode: SwapMode.PartialFill,
        });
        const trading = Number(quote.tradingFee ?? 0n);
        const protocol = Number(quote.protocolFee ?? 0n);
        if (Number(config.collectFeeMode) === 1) {
          const out = Number(quote.excludedTransferFeeAmountOut ?? quote.amountOut ?? 0n);
          if (out + trading + protocol > 0) feeNowPct = ((trading + protocol) / (out + trading + protocol)) * 100;
        } else {
          feeNowPct = ((trading + protocol) / Number(amountIn)) * 100;
        }
        feeSource = 'live swap quote (0.01 ' + quoteSymbol + ' buy, incl. protocol fee)';
      } catch (e) {
        partial.push(`Live fee quote unavailable (${String(e.message || e).slice(0, 80)}); fee shown from the config schedule.`);
      }
    }
    const fee = { ...scheduler, feeNowPct };
    // A scheduler only "decays" for the verdict if it is actually configured
    // and the quoted fee is still well above its floor.
    fee.decaying = scheduler.decaying && feeNowPct > scheduler.feeEndPct + 0.5;

    // 4) enrichment in parallel, each labelled, each optional
    const [dex, rug, flow, sigs] = await Promise.all([
      fetchJson(`https://api.dexscreener.com/token-pairs/v1/solana/${baseMint}`).catch(() => null),
      fetchJson(`https://api.rugcheck.xyz/v1/tokens/${baseMint}/report`, 20_000).catch(() => null),
      fetchJson(`https://dbc-flow.vercel.app/api/pools/${poolAddress}`).catch(() => null),
      rpcCall('getSignaturesForAddress', [poolAddress, { limit: 5 }]).catch(() => null),
    ]);

    let priceUsd = null, buysH1 = null, sellsH1 = null, pairCreatedAt = null;
    const pairs = Array.isArray(dex) ? dex : dex?.pairs || [];
    const pair = pairs.find((p) => p.pairAddress === poolAddress) || pairs.find((p) => p.dexId === 'meteoradbc');
    if (pair) {
      priceUsd = pair.priceUsd ? Number(pair.priceUsd) : null;
      buysH1 = pair.txns?.h1?.buys ?? null;
      sellsH1 = pair.txns?.h1?.sells ?? null;
      pairCreatedAt = pair.pairCreatedAt ?? null;
      sources.push('DexScreener (price, hourly buys/sells)');
    } else partial.push('DexScreener has no pair data for this launch yet.');

    let top10Pct = null, largestPct = null, totalHolders = null, creatorHoldingPct = null;
    if (rug?.topHolders) {
      const known = rug.knownAccounts || {};
      const ammAccounts = new Set(Object.entries(known)
        .filter(([, v]) => v.type === 'AMM' || v.type === 'LOCKER').map(([k]) => k));
      const marketVaults = new Set((rug.markets || []).map((m) => m.liquidityA).filter(Boolean));
      const real = rug.topHolders.filter((h) =>
        h.address !== ps.baseVault && h.owner !== POOL_AUTHORITY
        && !ammAccounts.has(h.address) && !ammAccounts.has(h.owner)
        && !marketVaults.has(h.address));
      if (real.length) {
        top10Pct = real.slice(0, 10).reduce((s, h) => s + (h.pct || 0), 0);
        largestPct = real[0].pct ?? null;
      }
      totalHolders = rug.totalHolders ?? null;
      const supply = rug.token?.supply;
      if (supply && rug.creatorBalance != null) {
        creatorHoldingPct = (Number(rug.creatorBalance) / Number(supply)) * 100;
      }
      sources.push('RugCheck (holders excl. pool vaults, creator balance)');
    } else partial.push('Holder concentration unavailable (RugCheck did not answer); verdict excludes it.');

    let devSells = null, snipers = null;
    if (flow && flow.pool === poolAddress) {
      devSells = flow.devSells ?? null;
      snipers = flow.snipers ?? null;
      sources.push('DBC Flow index (creator sells, snipers — recent window only)');
    }

    const createdAt = identity.created_at || pairCreatedAt || null;
    const ageMinutes = createdAt ? (Date.now() - createdAt) / 60_000 : null;

    const verdict = decideVerdict({
      migrated, progressPct, fee, top10Pct, largestPct,
      creatorHoldingPct, devSells, ageMinutes, buysH1, sellsH1,
    });

    const receipts = [
      { label: 'DBC pool account (curve state)', url: solscan.account(poolAddress) },
      { label: 'Token mint', url: solscan.token(baseMint) },
      { label: 'Creator wallet', url: solscan.account(ps.creator) },
      { label: 'Pool config (fee schedule, migration threshold)', url: solscan.account(ps.config) },
      { label: 'Quote vault (reserve)', url: solscan.account(ps.quoteVault) },
      ...((sigs || []).slice(0, 3).map((s) => ({
        label: `Recent pool transaction${s.blockTime ? ' · ' + new Date(s.blockTime * 1000).toISOString().slice(11, 19) + ' UTC' : ''}`,
        url: solscan.tx(s.signature),
      }))),
    ];

    const body = {
      fetchedAt: new Date().toISOString(),
      token: {
        mint: baseMint,
        name: identity.token_x?.name || pair?.baseToken?.name || 'Unknown launch',
        symbol: identity.token_x?.symbol || pair?.baseToken?.symbol || '',
        pool: poolAddress, creator: ps.creator, config: ps.config,
        quoteSymbol, priceUsd, createdAt,
      },
      curve: {
        reserve, threshold, progressPct, migrated,
        migrationProgress: Number(ps.migrationProgress),
      },
      fee: {
        nowPct: feeNowPct, startPct: scheduler.feeStartPct, endPct: scheduler.feeEndPct,
        decaying: fee.decaying, schedulerConfigured: scheduler.periodsTotal > 0,
        collectFeeMode: Number(config.collectFeeMode),
        dynamicFee: Number(config.poolFees.dynamicFee?.initialized || 0) === 1,
        source: feeSource,
        pointsToFloor: fee.decaying ? scheduler.pointsToFloor : null,
        activationType: Number(config.activationType), // 0 slot, 1 timestamp
      },
      holders: { top10Pct, largestPct, totalHolders, creatorHoldingPct },
      activity: { buysH1, sellsH1, devSells, snipers, ageMinutes },
      verdict, receipts, sources, partial,
    };
    cache.set(cacheKey, { at: Date.now(), body });
    res.setHeader('cache-control', 'public, s-maxage=30, stale-while-revalidate=60');
    return res.status(200).json(body);
  } catch (e) {
    const msg = String(e.message || e);
    const rateLimited = /429|rate limit|too many/i.test(msg);
    return res.status(rateLimited ? 429 : 502).json({
      error: rateLimited
        ? 'The public Solana RPC is rate-limiting right now. Wait a few seconds and try again — verdicts are cached once read.'
        : `Could not read this launch: ${msg.slice(0, 160)}`,
    });
  }
}

// Devnet verdict for launches created on /launch. Same on-chain decode via
// the official SDK, against devnet RPC. Mainnet enrichment (RugCheck,
// DexScreener, DBC Flow) does not index devnet, so holders/activity are
// null and labelled — the verdict degrades honestly. Quote is wrapped SOL
// for Asterfall devnet launches (9 decimals).
const DEVNET_RPC_URL = 'https://api.devnet.solana.com';
async function devnetVerdict(req, res, mint, poolParam, cacheKey) {
  const partial = [
    'Devnet launch — no real funds. Holder concentration and trade activity are not indexed on devnet; this verdict reads curve, fee and creator only.',
  ];
  try {
    const rpc = createSolanaRpc(DEVNET_RPC_URL);
    const client = new DynamicBondingCurveClient(rpc);
    let virtualPool = null;
    let poolAddress = poolParam || null;
    if (poolAddress) {
      virtualPool = await client.state.getPool(address(poolAddress)).catch(() => null);
    }
    if (!virtualPool && mint) {
      const found = await client.state.getPoolByBaseMint(address(mint)).catch(() => null);
      virtualPool = Array.isArray(found) ? found[0] : found;
      poolAddress = virtualPool?.address || virtualPool?.publicKey || poolAddress;
    }
    // getPool returns { poolState }; getPoolByBaseMint returns
    // { publicKey, account: { poolState } } — accept both shapes.
    const ps = virtualPool?.poolState || virtualPool?.account?.poolState;
    if (!ps) {
      return res.status(404).json({
        error: 'No devnet DBC pool found for that mint yet. If you just launched, wait a few seconds and try again.',
      });
    }
    const config = await client.state.getPoolConfig(ps.config);
    if (!config) return res.status(502).json({ error: 'Devnet pool config could not be read. Try again in a minute.' });

    const reserve = Number(ps.quoteReserve) / 1e9;
    const threshold = Number(config.migrationQuoteThreshold) / 1e9;
    const progressPct = threshold > 0 ? Math.min(100, (reserve / threshold) * 100) : 0;
    const migrated = Number(ps.isMigrated) === 1 || Number(ps.migrationProgress) >= 3;
    const currentPoint = await getCurrentPoint(rpc, config.activationType).catch(() => null);
    const elapsed = currentPoint != null ? Number(currentPoint) - Number(ps.activationPoint) : 0;
    const scheduler = currentFee(config.poolFees.baseFee, elapsed);
    const fee = { ...scheduler, feeNowPct: scheduler.feeNowPct };
    fee.decaying = scheduler.decaying && fee.feeNowPct > scheduler.feeEndPct + 0.5;

    const verdict = decideVerdict({
      migrated, progressPct, fee,
      top10Pct: null, largestPct: null, creatorHoldingPct: null,
      devSells: null, ageMinutes: null, buysH1: null, sellsH1: null,
    });

    const dev = (kind, a) => `https://solscan.io/${kind}/${a}?cluster=devnet`;
    const receipts = [
      ...(poolAddress ? [{ label: 'DBC pool account (devnet)', url: dev('account', poolAddress) }] : []),
      { label: 'Token mint (devnet)', url: dev('token', ps.baseMint || mint) },
      { label: 'Creator wallet (devnet)', url: dev('account', ps.creator) },
      { label: 'Pool config (devnet)', url: dev('account', ps.config) },
    ];
    const body = {
      network: 'devnet',
      fetchedAt: new Date().toISOString(),
      token: {
        mint: ps.baseMint || mint,
        name: String(req.query.name || 'Devnet launch').slice(0, 32),
        symbol: String(req.query.symbol || '').toUpperCase().slice(0, 10),
        pool: poolAddress, creator: ps.creator, config: ps.config,
        quoteSymbol: 'SOL', priceUsd: null, createdAt: null,
      },
      curve: { reserve, threshold, progressPct, migrated, migrationProgress: Number(ps.migrationProgress) },
      fee: {
        nowPct: fee.feeNowPct, startPct: scheduler.feeStartPct, endPct: scheduler.feeEndPct,
        decaying: fee.decaying, schedulerConfigured: scheduler.periodsTotal > 0,
        collectFeeMode: Number(config.collectFeeMode),
        dynamicFee: Number(config.poolFees.dynamicFee?.initialized || 0) === 1,
        source: 'fee config schedule (devnet)',
        pointsToFloor: fee.decaying ? scheduler.pointsToFloor : null,
        activationType: Number(config.activationType),
      },
      holders: { top10Pct: null, largestPct: null, totalHolders: null, creatorHoldingPct: null },
      activity: { buysH1: null, sellsH1: null, devSells: null, snipers: null, ageMinutes: null },
      verdict, receipts,
      sources: ['Solana devnet RPC + official Meteora DBC SDK (curve, reserve, fee config, creator)'],
      partial,
    };
    cache.set(cacheKey, { at: Date.now(), body });
    res.setHeader('cache-control', 'public, s-maxage=15, stale-while-revalidate=30');
    return res.status(200).json(body);
  } catch (e) {
    const msg = String(e.message || e);
    const rateLimited = /429|rate limit|too many/i.test(msg);
    return res.status(rateLimited ? 429 : 502).json({
      error: rateLimited
        ? 'The devnet RPC is rate-limiting right now. Wait a few seconds and try again.'
        : `Could not read this devnet launch: ${msg.slice(0, 160)}`,
    });
  }
}
