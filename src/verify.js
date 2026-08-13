// Verifier for the Kriya "Navi DEEP" vault wind-down withdrawal transaction.
// Runs identically in the browser and in Node — the same file is bundled into
// the page and imported by headless scripts.
//
// Principle: nothing the wallet or the page claims is trusted. Protocol addresses
// are pinned constants below; the variable values (a receipt's share, the DEEP
// floor) are recomputed here from chain state read independently.
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64 } from '@mysten/sui/utils';

export const PINNED = {
  // farm holding the StakeReceipt objects
  FARM_PKG:  '0xf9967b573d0c60c90adf6e50ea0990a924909d1a8dccc50c13a9169bb15664fb',
  FARM:      '0xa7f88642651b30e2cb0c1b40966133c85271a95959700de2ba1000d029cef4b5',
  FARM_VER:  '0xa68ba273d1fe660bec7fce39917d29db75d7abf468151887cc1954b4f7623167',
  RECEIPT_T: '0xba0dd78bdd5d1b5f02a689444522ea9a79e1bc4cd4d8e6a57b59f3fbcae5e978::farm::StakeReceipt',

  // Kriya package published 2026-08-12 07:56 UTC: brings navi_wind_down::withdraw_v2,
  // which pays the final share directly from the vault's balance — never touching Navi.
  KRIYA_PKG: '0xdb53b6b850d9a7b4c3ae3a2709f2f1ebcb5c2eb5e06470af96577e6ce8745ca3',
  VAULT:     '0x748888da967497bca207c8cfd1a2237113fb2335a79ae54e011249d2ec38fdf5',

  CLOCK:     '0x0000000000000000000000000000000000000000000000000000000000000006',
  VT:        '0xfe00a524d9d8776e1a920e603d4c39fc021fdde53325ba2aa3e6cbacbec815fa::kvl_navi_deep_ac_vt::KVL_NAVI_DEEP_AC_VT',
  DEEP:      '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP',

  // 0.005 SUI gas cap — ~3x the measured cost (0.0015). Kept low because the cap
  // has to be available as spendable balance, and a low cap avoids locking out
  // wallets with little SUI left.
  MAX_GAS:   5_000_000n,
  SLIPPAGE_BP: 100n,        // floor = 99% of the computed share (100 basis points)

  EFFECTS: { created: 1, deleted: 0, mutated: 5 },
  INPUTS: 8,
  COMMANDS: 4,
};

const hex = (b) => '0x' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const leU64 = (b) => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) + BigInt(b[i]); return n; };
const norm = (id) => '0x' + id.replace(/^0x/, '').padStart(64, '0');

/**
 * Exact DEEP share for a receipt, derived from vault state.
 * Replicates the contract's integer arithmetic bit for bit (validated against
 * real completed redemptions).
 */
export const quote = (shares, finalAssets, vtSupply) =>
  (BigInt(shares) * BigInt(finalAssets)) / BigInt(vtSupply);

/** Acceptable floor: the share minus the SLIPPAGE_BP tolerance. Becomes the transaction's min_out. */
export const floorOf = (shares, finalAssets, vtSupply) =>
  (quote(shares, finalAssets, vtSupply) * (10_000n - PINNED.SLIPPAGE_BP)) / 10_000n;

/**
 * Verifies already-built transaction bytes. Returns { ok, checks }.
 * `shares`, `finalAssets` and `vtSupply` come from chain reads; the floor is
 * recomputed here rather than trusted from the caller.
 */
export function verifyTxBytes(bytes, { signer, epoch, shares, finalAssets, vtSupply }) {
  const checks = [];
  const need = (name, cond, detail = '') => { checks.push({ name, ok: !!cond, detail }); return !!cond; };

  let d;
  try { d = Transaction.from(bytes).getData(); }
  catch (e) { return { ok: false, checks: [{ name: 'decode bytes', ok: false, detail: e.message }] }; }

  const S = norm(signer);
  const expectedShares = BigInt(shares);
  const expectedFloor = floorOf(shares, finalAssets, vtSupply);

  need('sender = connected account', norm(d.sender ?? '0x0') === S, d.sender ?? '(empty)');
  need(`exactly ${PINNED.COMMANDS} commands`, d.commands.length === PINNED.COMMANDS, `${d.commands.length}`);

  const gas = BigInt(d.gasData.budget ?? 0);
  need('gas cap ≤ 0.005 SUI', gas > 0n && gas <= PINNED.MAX_GAS, `${Number(gas) / 1e9} SUI`);
  need('gas paid from the connected account', norm(d.gasData.owner ?? d.sender ?? '0x0') === S);
  need('expires next epoch',
       d.expiration?.Epoch !== undefined && Number(d.expiration.Epoch) === Number(epoch) + 1,
       JSON.stringify(d.expiration ?? null));

  const inp = (i) => d.inputs[i];
  const objId = (i) => {
    const o = inp(i)?.Object;
    return norm(o?.SharedObject?.objectId ?? o?.ImmOrOwnedObject?.objectId ?? '0x0');
  };
  const pure = (i) => (inp(i)?.Pure?.bytes ? fromBase64(inp(i).Pure.bytes) : new Uint8Array());
  const argIdx = (a) => (a && a.Input !== undefined ? a.Input : -1);

  // ---- command 0: unstake::unstake -> Balance<VT> ----
  const c0 = d.commands[0]?.MoveCall;
  if (!need('command 0 is a MoveCall', !!c0)) return { ok: false, checks };
  need('command 0 calls the farm package', norm(c0.package) === norm(PINNED.FARM_PKG), c0.package);
  need('command 0 is unstake::unstake', c0.module === 'unstake' && c0.function === 'unstake',
       `${c0.module}::${c0.function}`);
  need('generic type is the vault token',
       c0.typeArguments.length === 1 && c0.typeArguments[0] === PINNED.VT, c0.typeArguments.join(','));
  need('command 0 has 5 arguments', c0.arguments.length === 5, `${c0.arguments.length}`);

  const [aFarm, aRcpt, aAmt, aVer, aClk] = c0.arguments.map(argIdx);
  need('arg0 = pinned farm object', objId(aFarm) === norm(PINNED.FARM), objId(aFarm));
  need('arg1 is an owned object (not shared)', !!inp(aRcpt)?.Object?.ImmOrOwnedObject, objId(aRcpt));
  need('arg2 = shares read from chain for this receipt',
       leU64(pure(aAmt)) === expectedShares, `${leU64(pure(aAmt))} (chain: ${expectedShares})`);
  need('arg3 = pinned farm version object', objId(aVer) === norm(PINNED.FARM_VER), objId(aVer));
  need('arg4 = Clock 0x6', objId(aClk) === norm(PINNED.CLOCK), objId(aClk));

  // ---- command 1: navi_wind_down::withdraw_v2 -> Balance<DEEP> ----
  const c1 = d.commands[1]?.MoveCall;
  if (!need('command 1 is a MoveCall', !!c1)) return { ok: false, checks };
  need('command 1 calls the pinned Kriya package', norm(c1.package) === norm(PINNED.KRIYA_PKG), c1.package);
  need('command 1 is navi_wind_down::withdraw_v2',
       c1.module === 'navi_wind_down' && c1.function === 'withdraw_v2', `${c1.module}::${c1.function}`);
  need('command 1 pays out DEEP from the vault token',
       c1.typeArguments.length === 2 && c1.typeArguments[0] === PINNED.DEEP && c1.typeArguments[1] === PINNED.VT,
       c1.typeArguments.join(','));
  need('command 1 has 3 arguments', c1.arguments.length === 3, `${c1.arguments.length}`);
  need('arg0 = pinned vault', objId(argIdx(c1.arguments[0])) === norm(PINNED.VAULT), objId(argIdx(c1.arguments[0])));
  need('command 1 consumes command 0\'s VT balance',
       c1.arguments[1]?.NestedResult?.[0] === 0 && c1.arguments[1]?.NestedResult?.[1] === 0);
  need('arg2 = floor recomputed from vault state',
       leU64(pure(argIdx(c1.arguments[2]))) === expectedFloor,
       `${leU64(pure(argIdx(c1.arguments[2])))} (recomputed: ${expectedFloor})`);

  // ---- command 2: coin::from_balance<DEEP> ----
  const c2 = d.commands[2]?.MoveCall;
  need('command 2 is 0x2::coin::from_balance',
       !!c2 && norm(c2.package) === norm('0x2') && c2.module === 'coin' && c2.function === 'from_balance',
       c2 ? `${c2.module}::${c2.function}` : '(missing)');
  need('command 2 consumes command 1\'s output',
       !!c2 && c2.arguments.length === 1 && c2.arguments[0].NestedResult?.[0] === 1
       && c2.arguments[0].NestedResult?.[1] === 0);
  need('command 2 uses DEEP', !!c2 && c2.typeArguments[0] === PINNED.DEEP, c2?.typeArguments.join(','));

  // ---- command 3: TransferObjects ----
  const c3 = d.commands[3]?.TransferObjects;
  need('command 3 is TransferObjects', !!c3);
  need('transfers exactly 1 object', !!c3 && c3.objects.length === 1, `${c3?.objects.length}`);
  need('transfers command 2\'s output', !!c3 && c3.objects[0].Result === 2);
  const dest = c3 && c3.address?.Input !== undefined ? hex(pure(c3.address.Input)) : '(not literal)';
  need('recipient = the connected account itself', norm(dest) === S, dest);

  need('no unused inputs', d.inputs.length === PINNED.INPUTS, `${d.inputs.length} inputs`);

  return { ok: checks.every((c) => c.ok), checks, floor: expectedFloor };
}

/** Checks the dry-run effects profile against what's expected. */
export function verifyEffects(fx, { signer, floor }) {
  const checks = [];
  const need = (name, cond, detail = '') => checks.push({ name, ok: !!cond, detail });
  const e = fx.effects;

  need('execution succeeded', e.status.status === 'success', e.status.error ?? '');
  need(`${PINNED.EFFECTS.created} object created`, (e.created ?? []).length === PINNED.EFFECTS.created,
       `${(e.created ?? []).length}`);
  need('no objects deleted', (e.deleted ?? []).length === PINNED.EFFECTS.deleted,
       `${(e.deleted ?? []).length}`);
  need(`${PINNED.EFFECTS.mutated} objects mutated`, (e.mutated ?? []).length === PINNED.EFFECTS.mutated,
       `${(e.mutated ?? []).length}`);

  const bc = fx.balanceChanges ?? [];
  const deep = bc.filter((b) => b.coinType === PINNED.DEEP);
  need('receives DEEP above the floor',
       deep.length === 1 && BigInt(deep[0].amount) >= BigInt(floor),
       deep.length ? `${Number(deep[0].amount) / 1e6} DEEP (floor ${Number(floor) / 1e6})` : '(none)');

  need('no VT left in the account', !bc.some((b) => b.coinType === PINNED.VT));

  const others = bc.filter((b) => b.coinType !== PINNED.DEEP && b.coinType !== '0x2::sui::SUI');
  need('no other coin moves', others.length === 0, others.map((o) => o.coinType).join(', '));

  const sui = bc.find((b) => b.coinType === '0x2::sui::SUI');
  need('only gas moves in SUI', !sui || BigInt(sui.amount) > -PINNED.MAX_GAS,
       sui ? `${Number(sui.amount) / 1e9} SUI` : '0');

  const outsiders = bc.filter((b) => {
    const o = b.owner?.AddressOwner ?? b.owner?.ObjectOwner;
    return o && norm(o) !== norm(signer);
  });
  need('nothing goes to a third party', outsiders.length === 0, `${outsiders.length}`);

  return { ok: checks.every((c) => c.ok), checks };
}
