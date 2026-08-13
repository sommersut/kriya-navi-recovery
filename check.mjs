#!/usr/bin/env node
// Diagnostic for the Kriya "Navi DEEP" vault wind-down.
//
//   node check.mjs                 -> vault state and whether the withdrawal route is open
//   node check.mjs <address>       -> the above + that wallet's receipts and what they're worth
//
// Read and simulate only (devInspect / dryRun). Never signs or moves anything.
import { SuiClient } from '@mysten/sui/client';
import { Transaction } from '@mysten/sui/transactions';
import { PINNED, quote, floorOf } from './src/verify.js';
import { vaultState, findReceipts } from './src/chain.js';

const RPC = process.env.SUI_RPC ?? 'https://sui-rpc.publicnode.com';
const client = new SuiClient({ url: RPC });
const addr = process.argv[2];

const deep = (n) => (Number(n) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 6 });
const vt = (n) => (Number(n) / 1e9).toLocaleString('en-US', { minimumFractionDigits: 9 });

console.log(`RPC: ${RPC}\n`);

// ---- 1. the vault ----
const st = await vaultState(client);
console.log('VAULT', PINNED.VAULT);
console.log('  DEEP left to distribute :', deep(st.finalAssets));
console.log('  VT in circulation       :', vt(st.vtSupply));
console.log('  rate                    :', (Number(st.finalAssets) / Number(st.vtSupply)).toFixed(9), 'DEEP per VT');
if (Object.keys(st.rewards).length)
  console.log('  rewards still held      :', Object.entries(st.rewards).map(([k, v]) => `${k}=${v}`).join(', '),
              '(released via claim_stored_reward_v2, which requires the admin\'s ManageCap)');

// ---- 2. is the route open? ----
const ANY = '0x0000000000000000000000000000000000000000000000000000000000000abc';
const probe = new Transaction();
probe.setSender(ANY);
const z = probe.moveCall({ target: '0x2::balance::zero', typeArguments: [PINNED.VT] });
probe.moveCall({
  target: `${PINNED.KRIYA_PKG}::navi_wind_down::withdraw_v2`, typeArguments: [PINNED.DEEP, PINNED.VT],
  arguments: [probe.object(PINNED.VAULT), z, probe.pure.u64(0)],
});
const r = await client.devInspectTransactionBlock({ sender: ANY, transactionBlock: probe });
const err = r.effects.status.error ?? '';
// with a zero balance the contract aborts in take_finalized_share; any VERSION-related
// error would mean the package changed and the route closed.
const versionWall = /version|pre_check_version|assert_current_version/i.test(err);
console.log('\nROUTE navi_wind_down::withdraw_v2');
console.log('  zero-balance probe :', r.effects.status.status, err ? `(${(err.match(/function_name: Some\("(\w+)"\)/) || [])[1] ?? err.slice(0, 60)})` : '');
console.log('  version wall        :', versionWall ? '*** PRESENT — the route may have closed ***' : 'absent (route open)');

// ---- 3. the wallet ----
if (!addr) {
  console.log('\nPass an address to see that wallet\'s receipts:');
  console.log('  node check.mjs 0x…');
  process.exit(0);
}

const rcpts = await findReceipts(client, addr);
console.log(`\nWALLET ${addr}`);
if (!rcpts.length) {
  console.log('  no receipt with a balance in this farm.');
  process.exit(0);
}

let total = 0n;
for (const rc of rcpts) {
  const q = quote(rc.shares, st.finalAssets, st.vtSupply);
  const fl = floorOf(rc.shares, st.finalAssets, st.vtSupply);
  total += q;

  const tx = new Transaction();
  tx.setSender(addr);
  tx.setGasBudget(Number(PINNED.MAX_GAS));
  const [bal] = tx.moveCall({
    target: `${PINNED.FARM_PKG}::unstake::unstake`, typeArguments: [PINNED.VT],
    arguments: [tx.object(PINNED.FARM), tx.object(rc.id), tx.pure.u64(rc.shares),
                tx.object(PINNED.FARM_VER), tx.object(PINNED.CLOCK)],
  });
  const [d] = tx.moveCall({
    target: `${PINNED.KRIYA_PKG}::navi_wind_down::withdraw_v2`, typeArguments: [PINNED.DEEP, PINNED.VT],
    arguments: [tx.object(PINNED.VAULT), bal, tx.pure.u64(fl)],
  });
  const coin = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [PINNED.DEEP], arguments: [d] });
  tx.transferObjects([coin], tx.pure.address(addr));

  let sim = 'not simulated';
  try {
    const fx = await client.dryRunTransactionBlock({ transactionBlock: await tx.build({ client }) });
    const got = (fx.balanceChanges ?? []).find((b) => b.coinType === PINNED.DEEP);
    sim = fx.effects.status.status === 'success'
      ? `simulation OK, returns ${deep(got?.amount ?? 0)} DEEP`
      : `SIMULATION FAILED: ${fx.effects.status.error}`;
  } catch (e) { sim = 'simulation error: ' + e.message; }

  console.log(`  ${rc.id}`);
  console.log(`     ${vt(rc.shares)} VT  ->  ${deep(q)} DEEP   (floor ${deep(fl)})`);
  console.log(`     ${sim}`);
}
const sui = await client.getBalance({ owner: addr });
console.log(`\n  TOTAL: ${deep(total)} DEEP across ${rcpts.length} receipt(s)`);
console.log(`  SUI for gas: ${(Number(sui.totalBalance) / 1e9).toFixed(4)} (each redemption costs ~0.0015)`);
