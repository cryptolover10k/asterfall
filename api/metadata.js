// GET /api/metadata?name=<token name>&symbol=<ticker>
// Metaplex-style token metadata JSON for devnet launches from /launch.
// The launch transaction points its metadata URI here, so a devnet token
// carries its real name/symbol instead of a generic placeholder.
export default function handler(req, res) {
  const name = String(req.query.name || 'Asterfall Devnet Launch').slice(0, 32);
  const symbol = String(req.query.symbol || 'ASTAR').toUpperCase().slice(0, 10);
  res.setHeader('cache-control', 'public, s-maxage=86400');
  return res.status(200).json({
    name,
    symbol,
    description:
      'Launched on a Meteora Dynamic Bonding Curve on Solana devnet through ' +
      'Asterfall — Launch Vigil. Devnet rehearsal token: no real funds, no value.',
    image: 'https://asterfall.govmind.xyz/logo.svg',
    external_url: 'https://asterfall.govmind.xyz/launch',
  });
}
