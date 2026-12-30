// Asterfall devnet launch helpers — pure, no I/O, unit-tested.
// The launch page is devnet-only: no real funds, wallet signs in-browser,
// Asterfall never sees a seed phrase or private key.

export const DEVNET_RPC = 'https://api.devnet.solana.com';
export const DEVNET_FAUCET = 'https://faucet.solana.com/';
// Rent for config + pool + mint + metadata + ATAs plus fees. The spike
// budgeted ~0.1–0.2 devnet SOL; block below 0.25 so a launch does not
// fail halfway for rent, and tell people to faucet 1 SOL (free, devnet).
export const MIN_LAUNCH_BALANCE_SOL = 0.25;
export const RECOMMENDED_FAUCET_SOL = 1;

export function validateTokenInput(name, symbol) {
  const n = String(name || '').trim();
  const s = String(symbol || '').trim().toUpperCase();
  if (!n) return { ok: false, error: 'Give your devnet token a name first.' };
  if (n.length > 32) return { ok: false, error: 'Token name is too long — 32 characters max (Metaplex limit).' };
  if (!s) return { ok: false, error: 'Give your devnet token a symbol (ticker) first.' };
  if (s.length > 10) return { ok: false, error: 'Symbol is too long — 10 characters max (Metaplex limit).' };
  if (!/^[A-Z0-9]+$/.test(s)) return { ok: false, error: 'Symbol must be letters and numbers only, e.g. ASTAR.' };
  return { ok: true, name: n, symbol: s };
}

export function isLowBalance(balanceSol) {
  return balanceSol == null || balanceSol < MIN_LAUNCH_BALANCE_SOL;
}

// Kit AccountRole: 0 readonly, 1 writable, 2 readonly signer, 3 writable signer.
export function accountRoleFlags(role) {
  return { isSigner: role >= 2, isWritable: role === 1 || role === 3 };
}

export function solscanDevnet(kind, value) {
  return `https://solscan.io/${kind}/${value}?cluster=devnet`;
}

// Plain-English errors for the three failures people actually hit.
export function friendlyLaunchError(err) {
  const msg = String(err?.message || err || '');
  if (err?.code === 4001 || /reject|denied|cancel/i.test(msg)) {
    return 'You rejected the signature in your wallet. Nothing was launched and nothing was spent. Tap Launch again when ready.';
  }
  if (/insufficient|lamports|rent/i.test(msg)) {
    return `Not enough devnet SOL for rent and fees. Get ${RECOMMENDED_FAUCET_SOL} free devnet SOL from the faucet, wait a few seconds, then try again.`;
  }
  if (/blockhash|expired/i.test(msg)) {
    return 'The transaction expired before it landed (devnet blockhashes are short-lived). Nothing was launched — tap Launch again.';
  }
  if (/failed to fetch|network|429|rate/i.test(msg)) {
    return 'The devnet RPC did not answer (it rate-limits). Wait a few seconds and tap Launch again.';
  }
  return `Launch failed: ${msg.slice(0, 220) || 'unknown error'}. Nothing was spent beyond any devnet fee already paid.`;
}
