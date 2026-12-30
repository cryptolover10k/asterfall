import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateTokenInput, isLowBalance, accountRoleFlags,
  solscanDevnet, friendlyLaunchError, MIN_LAUNCH_BALANCE_SOL,
} from '../lib/launch.js';

test('valid name/symbol passes, symbol uppercased and trimmed', () => {
  const r = validateTokenInput('  Asterfall Test Star ', ' astar ');
  assert.equal(r.ok, true);
  assert.equal(r.name, 'Asterfall Test Star');
  assert.equal(r.symbol, 'ASTAR');
});

test('empty, over-long, and non-alphanumeric inputs are rejected plainly', () => {
  assert.equal(validateTokenInput('', 'ASTAR').ok, false);
  assert.equal(validateTokenInput('x'.repeat(33), 'ASTAR').ok, false);
  assert.equal(validateTokenInput('Star', '').ok, false);
  assert.equal(validateTokenInput('Star', 'A'.repeat(11)).ok, false);
  assert.equal(validateTokenInput('Star', 'AS-TAR').ok, false);
});

test('low-balance gate blocks under the rent budget, passes at/above it', () => {
  assert.equal(isLowBalance(null), true);
  assert.equal(isLowBalance(0), true);
  assert.equal(isLowBalance(MIN_LAUNCH_BALANCE_SOL - 0.01), true);
  assert.equal(isLowBalance(MIN_LAUNCH_BALANCE_SOL), false);
  assert.equal(isLowBalance(2), false);
});

test('Kit account roles map to web3.js signer/writable flags', () => {
  assert.deepEqual(accountRoleFlags(0), { isSigner: false, isWritable: false });
  assert.deepEqual(accountRoleFlags(1), { isSigner: false, isWritable: true });
  assert.deepEqual(accountRoleFlags(2), { isSigner: true, isWritable: false });
  assert.deepEqual(accountRoleFlags(3), { isSigner: true, isWritable: true });
});

test('receipt links are pinned to devnet cluster', () => {
  assert.equal(solscanDevnet('tx', 'abc'), 'https://solscan.io/tx/abc?cluster=devnet');
  assert.equal(solscanDevnet('token', 'xyz'), 'https://solscan.io/token/xyz?cluster=devnet');
});

test('wallet rejection, low balance, expiry, and RPC errors read plainly', () => {
  assert.match(friendlyLaunchError({ code: 4001, message: 'User rejected' }), /rejected the signature/);
  assert.match(friendlyLaunchError(new Error('insufficient lamports')), /faucet/);
  assert.match(friendlyLaunchError(new Error('blockhash expired')), /expired/);
  assert.match(friendlyLaunchError(new Error('Failed to fetch')), /rate-limits/);
  assert.match(friendlyLaunchError(new Error('custom program error 0x1')), /Launch failed/);
});
