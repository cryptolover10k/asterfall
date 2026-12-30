// GET /api/launches — live DBC launches for the picker strip.
// Discovery only (third-party DBC Flow index, recent window); verdict
// numbers always come from on-chain reads in /api/verdict.
let cache = { at: 0, body: null };

export default async function handler(req, res) {
  if (cache.body && Date.now() - cache.at < 30_000) {
    return res.status(200).json(cache.body);
  }
  try {
    const r = await fetch('https://dbc-flow.vercel.app/api/pools?sort=progress&status=bonding&limit=24', {
      headers: { accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const launches = (data.pools || [])
      .filter((p) => p.mint && p.pool && p.progress > 1 && p.progress < 100)
      .slice(0, 8)
      .map((p) => ({
        mint: p.mint, pool: p.pool,
        symbol: p.symbol || '', name: p.name || '',
        progress: Math.round(p.progress * 10) / 10,
        quoteSymbol: p.quoteSymbol || 'SOL',
      }));
    const body = {
      fetchedAt: new Date().toISOString(),
      source: 'DBC Flow index (third-party, recent window) — discovery only',
      launches,
    };
    cache = { at: Date.now(), body };
    res.setHeader('cache-control', 'public, s-maxage=30, stale-while-revalidate=60');
    return res.status(200).json(body);
  } catch (e) {
    return res.status(502).json({ error: 'Live launch list unavailable right now. Paste a mint instead.', launches: [] });
  }
}
