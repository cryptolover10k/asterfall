# Asterfall — Launch Vigil

**Every launch is a falling star.**

I built Asterfall for Meteora Shipmas (Dec 26–31, 2026). Paste a token mint
launched on Meteora's Dynamic Bonding Curve (DBC) and I show whether that
launch is on track to graduate or burn out — curve progress against the
migration threshold, the fee a buyer actually pays right now, creator
behaviour, and holder concentration — with a Solscan receipt for every claim,
before you buy the curve.

Team GovMind. I built this alone.

## Who it's for

- **Buyers eyeing a fresh DBC launch** who cannot tell from a price chart
  whether the curve can fill, what fee they are about to pay, or whether three
  wallets already own the float.
- **Creators** who want a shareable, receipt-backed reading of their own
  launch instead of a screenshot and a claim.
- **Anyone burned by an early-launch fee trap**: some launches start with a
  fee as high as 90% that decays over seconds or minutes. Asterfall says
  "wait" only when a launch actually configured that scheduler.

## What it does

- **Live launch picker.** Launches currently on the curve, tap one for an
  instant verdict. Discovery comes from a third-party DBC index and is
  labelled as such; verdict numbers never come from the index.
- **Paste-a-mint verdict.** Three states, in plain English:
  - **On track to graduate** — reserve close to the migration threshold, fee
    settled, no concentration or creator red flag in the check.
  - **Wait** — the early-launch fee is still decaying, or the curve has not
    proven it can fill yet.
  - **Burnout risk — walk away** — concentrated holders, a creator who
    already sold out, or a curve stalled far from graduation.
  - A launch that already migrated reads **Already graduated**; Asterfall
    only judges launches still on the curve.
- **Four numbers that matter.** Curve progress (quote reserve vs migration
  threshold), fee right now (live swap quote including protocol fee), top-10
  holder share with pool vaults excluded, and what the creator still holds.
- **Flags with levels.** Every check that fed the verdict is listed as good,
  warn, bad, or unknown. Unknown means I could not read it — it is never
  silently filled in.
- **Receipts.** Pool account, mint, creator wallet, pool config, quote
  vault, and recent pool transactions, all linked to Solscan.
- **Devnet launch page (`/launch`).** I added a clearly labelled devnet
  rehearsal: connect a wallet, name a token, and launch it on a real
  Meteora DBC curve on Solana devnet — no real funds — then get
  Asterfall's verdict on your own launch in one tap. See below.

## How verdicts work

The verdict core is deterministic and unit-tested (`lib/verdict.js`,
22 scenario tests). Inputs are measured values or `null`; nulls degrade the
verdict honestly instead of becoming invented numbers.

- **Burnout** if top-10 holders control ≥60% of supply (pool vaults
  excluded), one wallet holds ≥35%, the creator sold and holds almost
  nothing before the curve is halfway, or the curve is under 10% after
  6+ hours (stalled).
- **Wait — fee decaying** if the current fee is ≥5%, a fee scheduler is
  actually configured, and the fee is still decaying toward a floor at most
  a third of the current fee. Most Meteora launches use a fixed fee
  (0.25–2% in my samples), so this state never fires by assumption.
- **Graduation track** at ≥75% progress with no fatal flag, or ≥50% with no
  warning flags.
- Otherwise **Wait — not proven yet**.

Fee maths follows Meteora's scheduler decoding: `firstFactor` is the number
of periods, `secondFactor` the period frequency (slots or seconds per the
config's activation type), `thirdFactor` the reduction factor over a 1e9
denominator. The headline fee comes from a live `swapQuote2` quote for a
0.01-quote-unit buy: protocol fee is separate from trading fee, and when
`collectFeeMode` is 1 the fees are denominated in the output token, so the
percentage is `(tradingFee + protocolFee) / (output + tradingFee +
protocolFee)`. Getting that wrong produces nonsense fees over 100%; it is
the easiest bug to ship, so I tested against real pools.

## Devnet launch (`/launch`)

**Devnet only — no real funds.** I built `/launch` so anyone can rehearse
the full DBC flow before risking a mainnet launch:

1. Connect Phantom (or another injected Solana wallet) and switch it to
   Devnet so balances display correctly. The page sends the transaction
   to devnet itself, so it cannot land on mainnet.
2. Get free devnet SOL from the Solana faucet (about 0.25 SOL covers
   account rent and fees; request 1).
3. Name the token. The curve is fixed for rehearsal: 1 billion supply,
   6 decimals, immutable authority, fixed 1% base fee, small
   10 → 100 SOL market-cap curve so graduation is reachable.
4. Sign once. One transaction creates the DBC config, the mint (metadata
   served from `/api/metadata`) and the pool, built with Meteora's
   official SDK v3 (`buildCurveWithMarketCap` → `createConfigAndPool`).
   Kit instructions are converted to web3.js instructions for the
   wallet; the ephemeral config/mint keypairs are generated in the
   browser, co-sign that one transaction, and are discarded. The
   transaction is simulated on devnet before the wallet is asked to
   sign, so config errors surface in plain words.
5. One tap fetches the verdict for your own launch
   (`/api/verdict?network=devnet&mint=…`), decoded from devnet chain
   state with Solscan devnet receipts.

Honest limits of the launch page: devnet SOL and the token are
worthless; holder/trade enrichment does not index devnet, so a devnet
verdict reads curve, fee and creator only and says so. I never ask for
a seed phrase or private key, I hold no custody, and there is no
mainnet launch button — there will not be one.

## Data sources

| Field | Source | Notes |
|---|---|---|
| Curve progress, reserve, threshold, creator, fee config, migrated state | Solana RPC + official `@meteora-ag/dynamic-bonding-curve-sdk` v3 (`getPool`, `getPoolConfig`) | Source of truth |
| Fee right now | SDK `swapQuote2`, local quote | Falls back to the config schedule, labelled, if the quote throws (e.g. Token-2022 quote mint) |
| Mint → pool lookup, token name/symbol | `dbc.datapi.meteora.ag` pool index (undocumented, identity only) | DexScreener `meteoradbc` pair as fallback |
| Price, hourly buys/sells | DexScreener token-pairs | Enrichment only |
| Holders, creator balance | RugCheck report | Pool base vault, pool-authority owner, and known AMM/locker vaults excluded — otherwise the vault reads as a 70–96% "top holder" |
| Creator sells, snipers, live picker | DBC Flow index (third-party) | Recent window only, labelled; never feeds curve numbers |
| Receipts | `getSignaturesForAddress(pool)` → Solscan | |

Meteora publishes data APIs for DLMM and DAMM but none for DBC, which is
exactly the gap Asterfall fills: the verdict core is decoded from chain
state, not scraped from a launchpad page.

## Honest limits

- A verdict is a reading of a launch's current shape, **not a prediction
  and not financial advice**. Curves can fill or die in minutes.
- **No baseline percentile yet.** Comparing against graduated-vs-dead
  launches needs a labelled offline snapshot; I would rather ship without
  percentiles than fake a sample. That is the first planned addition.
- Holder data is third-party (RugCheck) and can lag; creator-sell counts
  come from an index with a recent window, so old sells may be missed.
  Both are labelled in every verdict, with fetch time and partial-data
  notes when a source does not answer.
- The public Solana RPC rate-limits under load. Verdicts are cached
  30–60 seconds and degrade to labelled partial verdicts; setting
  `SOLANA_RPC_URL` (e.g. a Helius URL) in the deployment environment
  raises the ceiling. No key is needed to run Asterfall.
- On mainnet, no wallet connection, no custody, no trading — Asterfall
  only reads. The only wallet connection is `/launch`, devnet-only and
  labelled everywhere; there is no mainnet launch button and there will
  not be one.

## Run it

```bash
npm install
npm test          # 22 verdict scenario tests + 6 devnet launch helper tests
npx vercel dev    # or any static host + the two functions in api/
```

Environment (optional): `SOLANA_RPC_URL` or `HELIUS_RPC_URL`. See
`.env.example`. Never commit a real key.

## Structure

```
index.html        the page (mobile-first, verdict above the fold)
launch.html       devnet launch page (/launch, no real funds)
api/verdict.js    mint → on-chain verdict with receipts (mainnet + devnet)
api/launches.js   live-launch picker (discovery only)
api/metadata.js   token metadata JSON for devnet launches
lib/verdict.js    pure verdict + fee-scheduler logic
lib/launch.js     pure devnet launch helpers (validation, errors, links)
test/             scenario tests for verdict + launch logic
```

## License

MIT. See [LICENSE](LICENSE). Copyright Christian John, 2026.
