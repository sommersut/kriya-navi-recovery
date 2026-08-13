#!/usr/bin/env node
// Diagnóstico do cofre Kriya "Navi DEEP" em wind-down.
//
//   node check.mjs                 -> estado do cofre e se a rota de resgate está aberta
//   node check.mjs <endereço>      -> o acima + os recibos daquela carteira e quanto valem
//
// Só faz leitura e simulação (devInspect / dryRun). Nunca assina nem move nada.
import { SuiClient } from '@mysten/sui/client';
import { Transaction } from '@mysten/sui/transactions';
import { PINNED, quote, floorOf } from './src/verify.js';
import { vaultState, findReceipts } from './src/chain.js';

const RPC = process.env.SUI_RPC ?? 'https://sui-rpc.publicnode.com';
const client = new SuiClient({ url: RPC });
const addr = process.argv[2];

const deep = (n) => (Number(n) / 1e6).toLocaleString('pt-BR', { minimumFractionDigits: 6 });
const vt = (n) => (Number(n) / 1e9).toLocaleString('pt-BR', { minimumFractionDigits: 9 });

console.log(`RPC: ${RPC}\n`);

// ---- 1. o cofre ----
const st = await vaultState(client);
console.log('COFRE', PINNED.VAULT);
console.log('  DEEP a distribuir :', deep(st.finalAssets));
console.log('  VT em circulação  :', vt(st.vtSupply));
console.log('  taxa              :', (Number(st.finalAssets) / Number(st.vtSupply)).toFixed(9), 'DEEP por VT');
if (Object.keys(st.rewards).length)
  console.log('  prêmios retidos   :', Object.entries(st.rewards).map(([k, v]) => `${k}=${v}`).join(', '),
              '(saem por claim_stored_reward_v2, que exige ManageCap do admin)');

// ---- 2. a rota está aberta? ----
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
// com saldo zero o contrato aborta em take_finalized_share; qualquer erro de VERSÃO
// significaria que o pacote mudou e a rota fechou.
const versionWall = /version|pre_check_version|assert_current_version/i.test(err);
console.log('\nROTA navi_wind_down::withdraw_v2');
console.log('  sonda com saldo zero:', r.effects.status.status, err ? `(${(err.match(/function_name: Some\("(\w+)"\)/) || [])[1] ?? err.slice(0, 60)})` : '');
console.log('  muro de versão      :', versionWall ? '*** PRESENTE — a rota pode ter fechado ***' : 'ausente (rota livre)');

// ---- 3. a carteira ----
if (!addr) {
  console.log('\nPasse um endereço para ver os recibos daquela carteira:');
  console.log('  node check.mjs 0x…');
  process.exit(0);
}

const rcpts = await findReceipts(client, addr);
console.log(`\nCARTEIRA ${addr}`);
if (!rcpts.length) {
  console.log('  nenhum recibo com saldo neste farm.');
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

  let sim = 'não simulado';
  try {
    const fx = await client.dryRunTransactionBlock({ transactionBlock: await tx.build({ client }) });
    const got = (fx.balanceChanges ?? []).find((b) => b.coinType === PINNED.DEEP);
    sim = fx.effects.status.status === 'success'
      ? `simulação OK, devolve ${deep(got?.amount ?? 0)} DEEP`
      : `SIMULAÇÃO FALHOU: ${fx.effects.status.error}`;
  } catch (e) { sim = 'erro ao simular: ' + e.message; }

  console.log(`  ${rc.id}`);
  console.log(`     ${vt(rc.shares)} VT  ->  ${deep(q)} DEEP   (piso ${deep(fl)})`);
  console.log(`     ${sim}`);
}
const sui = await client.getBalance({ owner: addr });
console.log(`\n  TOTAL: ${deep(total)} DEEP em ${rcpts.length} recibo(s)`);
console.log(`  SUI para gás: ${(Number(sui.totalBalance) / 1e9).toFixed(4)} (cada resgate custa ~0,0015)`);
