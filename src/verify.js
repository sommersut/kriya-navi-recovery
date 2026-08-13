// Validador da transação de resgate do cofre Kriya "Navi DEEP" em wind-down.
// Roda igual no navegador e no Node — o mesmo arquivo é bundlado na página
// e importado pelos testes headless.
//
// Princípio: nada do que a carteira ou a página dizem é aceito. Os endereços de
// protocolo são fixos (constantes abaixo) e os valores variáveis (cotas do recibo,
// piso em DEEP) são recalculados aqui a partir do estado lido da cadeia.
import { Transaction } from '@mysten/sui/transactions';
import { fromBase64 } from '@mysten/sui/utils';

export const PINNED = {
  // farm onde ficam os StakeReceipt
  FARM_PKG:  '0xf9967b573d0c60c90adf6e50ea0990a924909d1a8dccc50c13a9169bb15664fb',
  FARM:      '0xa7f88642651b30e2cb0c1b40966133c85271a95959700de2ba1000d029cef4b5',
  FARM_VER:  '0xa68ba273d1fe660bec7fce39917d29db75d7abf468151887cc1954b4f7623167',
  RECEIPT_T: '0xba0dd78bdd5d1b5f02a689444522ea9a79e1bc4cd4d8e6a57b59f3fbcae5e978::farm::StakeReceipt',

  // pacote da Kriya publicado em 2026-08-12 07:56 UTC: traz navi_wind_down::withdraw_v2,
  // que paga a cota final direto do saldo do cofre — sem tocar na Navi.
  KRIYA_PKG: '0xdb53b6b850d9a7b4c3ae3a2709f2f1ebcb5c2eb5e06470af96577e6ce8745ca3',
  VAULT:     '0x748888da967497bca207c8cfd1a2237113fb2335a79ae54e011249d2ec38fdf5',

  CLOCK:     '0x0000000000000000000000000000000000000000000000000000000000000006',
  VT:        '0xfe00a524d9d8776e1a920e603d4c39fc021fdde53325ba2aa3e6cbacbec815fa::kvl_navi_deep_ac_vt::KVL_NAVI_DEEP_AC_VT',
  DEEP:      '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP',

  // 0,005 SUI de teto — ~3x o consumo medido (0,0015). O teto precisa estar
  // disponível como saldo na carteira, então mantê-lo baixo evita travar quem tem pouco SUI.
  MAX_GAS:   5_000_000n,
  SLIPPAGE_BP: 100n,        // piso = 99% da cota calculada (100 basis points)

  EFFECTS: { created: 1, deleted: 0, mutated: 5 },
  INPUTS: 8,
  COMMANDS: 4,
};

const hex = (b) => '0x' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const leU64 = (b) => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) + BigInt(b[i]); return n; };
const norm = (id) => '0x' + id.replace(/^0x/, '').padStart(64, '0');

/**
 * Cota exata em DEEP de um recibo, a partir do estado do cofre.
 * Reproduz bit a bit a aritmética inteira do contrato (validado contra resgates reais).
 */
export const quote = (shares, finalAssets, vtSupply) =>
  (BigInt(shares) * BigInt(finalAssets)) / BigInt(vtSupply);

/** Piso aceitável: a cota menos a tolerância de SLIPPAGE_BP. Vira o min_out da transação. */
export const floorOf = (shares, finalAssets, vtSupply) =>
  (quote(shares, finalAssets, vtSupply) * (10_000n - PINNED.SLIPPAGE_BP)) / 10_000n;

/**
 * Verifica bytes de transação já construídos. Devolve { ok, checks }.
 * `shares`, `finalAssets` e `vtSupply` vêm de leitura da cadeia; o piso é recalculado aqui.
 */
export function verifyTxBytes(bytes, { signer, epoch, shares, finalAssets, vtSupply }) {
  const checks = [];
  const need = (name, cond, detail = '') => { checks.push({ name, ok: !!cond, detail }); return !!cond; };

  let d;
  try { d = Transaction.from(bytes).getData(); }
  catch (e) { return { ok: false, checks: [{ name: 'decodificar bytes', ok: false, detail: e.message }] }; }

  const S = norm(signer);
  const expectedShares = BigInt(shares);
  const expectedFloor = floorOf(shares, finalAssets, vtSupply);

  need('remetente = conta conectada', norm(d.sender ?? '0x0') === S, d.sender ?? '(vazio)');
  need(`exatamente ${PINNED.COMMANDS} comandos`, d.commands.length === PINNED.COMMANDS, `${d.commands.length}`);

  const gas = BigInt(d.gasData.budget ?? 0);
  need('teto de gás ≤ 0,005 SUI', gas > 0n && gas <= PINNED.MAX_GAS, `${Number(gas) / 1e9} SUI`);
  need('paga o gás a partir da conta conectada', norm(d.gasData.owner ?? d.sender ?? '0x0') === S);
  need('expira no próximo epoch',
       d.expiration?.Epoch !== undefined && Number(d.expiration.Epoch) === Number(epoch) + 1,
       JSON.stringify(d.expiration ?? null));

  const inp = (i) => d.inputs[i];
  const objId = (i) => {
    const o = inp(i)?.Object;
    return norm(o?.SharedObject?.objectId ?? o?.ImmOrOwnedObject?.objectId ?? '0x0');
  };
  const pure = (i) => (inp(i)?.Pure?.bytes ? fromBase64(inp(i).Pure.bytes) : new Uint8Array());
  const argIdx = (a) => (a && a.Input !== undefined ? a.Input : -1);

  // ---- comando 0: unstake::unstake -> Balance<VT> ----
  const c0 = d.commands[0]?.MoveCall;
  if (!need('comando 0 é MoveCall', !!c0)) return { ok: false, checks };
  need('comando 0 chama o pacote do farm', norm(c0.package) === norm(PINNED.FARM_PKG), c0.package);
  need('comando 0 é unstake::unstake', c0.module === 'unstake' && c0.function === 'unstake',
       `${c0.module}::${c0.function}`);
  need('tipo genérico é o token do cofre',
       c0.typeArguments.length === 1 && c0.typeArguments[0] === PINNED.VT, c0.typeArguments.join(','));
  need('comando 0 tem 5 argumentos', c0.arguments.length === 5, `${c0.arguments.length}`);

  const [aFarm, aRcpt, aAmt, aVer, aClk] = c0.arguments.map(argIdx);
  need('arg0 = farm fixado', objId(aFarm) === norm(PINNED.FARM), objId(aFarm));
  need('arg1 é objeto próprio (não compartilhado)', !!inp(aRcpt)?.Object?.ImmOrOwnedObject, objId(aRcpt));
  need('arg2 = cotas lidas na cadeia para este recibo',
       leU64(pure(aAmt)) === expectedShares, `${leU64(pure(aAmt))} (cadeia: ${expectedShares})`);
  need('arg3 = objeto de versão do farm fixado', objId(aVer) === norm(PINNED.FARM_VER), objId(aVer));
  need('arg4 = Clock 0x6', objId(aClk) === norm(PINNED.CLOCK), objId(aClk));

  // ---- comando 1: navi_wind_down::withdraw_v2 -> Balance<DEEP> ----
  const c1 = d.commands[1]?.MoveCall;
  if (!need('comando 1 é MoveCall', !!c1)) return { ok: false, checks };
  need('comando 1 chama o pacote fixado da Kriya', norm(c1.package) === norm(PINNED.KRIYA_PKG), c1.package);
  need('comando 1 é navi_wind_down::withdraw_v2',
       c1.module === 'navi_wind_down' && c1.function === 'withdraw_v2', `${c1.module}::${c1.function}`);
  need('comando 1 devolve DEEP a partir do token do cofre',
       c1.typeArguments.length === 2 && c1.typeArguments[0] === PINNED.DEEP && c1.typeArguments[1] === PINNED.VT,
       c1.typeArguments.join(','));
  need('comando 1 tem 3 argumentos', c1.arguments.length === 3, `${c1.arguments.length}`);
  need('arg0 = cofre fixado', objId(argIdx(c1.arguments[0])) === norm(PINNED.VAULT), objId(argIdx(c1.arguments[0])));
  need('comando 1 consome o saldo VT do comando 0',
       c1.arguments[1]?.NestedResult?.[0] === 0 && c1.arguments[1]?.NestedResult?.[1] === 0);
  need('arg2 = piso recalculado a partir do estado do cofre',
       leU64(pure(argIdx(c1.arguments[2]))) === expectedFloor,
       `${leU64(pure(argIdx(c1.arguments[2])))} (recalculado: ${expectedFloor})`);

  // ---- comando 2: coin::from_balance<DEEP> ----
  const c2 = d.commands[2]?.MoveCall;
  need('comando 2 é 0x2::coin::from_balance',
       !!c2 && norm(c2.package) === norm('0x2') && c2.module === 'coin' && c2.function === 'from_balance',
       c2 ? `${c2.module}::${c2.function}` : '(ausente)');
  need('comando 2 consome a saída do comando 1',
       !!c2 && c2.arguments.length === 1 && c2.arguments[0].NestedResult?.[0] === 1
       && c2.arguments[0].NestedResult?.[1] === 0);
  need('comando 2 usa DEEP', !!c2 && c2.typeArguments[0] === PINNED.DEEP, c2?.typeArguments.join(','));

  // ---- comando 3: TransferObjects ----
  const c3 = d.commands[3]?.TransferObjects;
  need('comando 3 é TransferObjects', !!c3);
  need('transfere exatamente 1 objeto', !!c3 && c3.objects.length === 1, `${c3?.objects.length}`);
  need('transfere a saída do comando 2', !!c3 && c3.objects[0].Result === 2);
  const dest = c3 && c3.address?.Input !== undefined ? hex(pure(c3.address.Input)) : '(não literal)';
  need('destinatário = a própria conta conectada', norm(dest) === S, dest);

  need('sem entradas não utilizadas', d.inputs.length === PINNED.INPUTS, `${d.inputs.length} entradas`);

  return { ok: checks.every((c) => c.ok), checks, floor: expectedFloor };
}

/** Confere o perfil de efeitos do dry run contra o esperado. */
export function verifyEffects(fx, { signer, floor }) {
  const checks = [];
  const need = (name, cond, detail = '') => checks.push({ name, ok: !!cond, detail });
  const e = fx.effects;

  need('execução bem-sucedida', e.status.status === 'success', e.status.error ?? '');
  need(`${PINNED.EFFECTS.created} objeto criado`, (e.created ?? []).length === PINNED.EFFECTS.created,
       `${(e.created ?? []).length}`);
  need('nenhum objeto deletado', (e.deleted ?? []).length === PINNED.EFFECTS.deleted,
       `${(e.deleted ?? []).length}`);
  need(`${PINNED.EFFECTS.mutated} objetos mutados`, (e.mutated ?? []).length === PINNED.EFFECTS.mutated,
       `${(e.mutated ?? []).length}`);

  const bc = fx.balanceChanges ?? [];
  const deep = bc.filter((b) => b.coinType === PINNED.DEEP);
  need('recebe DEEP acima do piso',
       deep.length === 1 && BigInt(deep[0].amount) >= BigInt(floor),
       deep.length ? `${Number(deep[0].amount) / 1e6} DEEP (piso ${Number(floor) / 1e6})` : '(nenhum)');

  need('nenhum VT sobra na conta', !bc.some((b) => b.coinType === PINNED.VT));

  const others = bc.filter((b) => b.coinType !== PINNED.DEEP && b.coinType !== '0x2::sui::SUI');
  need('nenhuma outra moeda se move', others.length === 0, others.map((o) => o.coinType).join(', '));

  const sui = bc.find((b) => b.coinType === '0x2::sui::SUI');
  need('só o gás sai em SUI', !sui || BigInt(sui.amount) > -PINNED.MAX_GAS,
       sui ? `${Number(sui.amount) / 1e9} SUI` : '0');

  const outsiders = bc.filter((b) => {
    const o = b.owner?.AddressOwner ?? b.owner?.ObjectOwner;
    return o && norm(o) !== norm(signer);
  });
  need('nada vai para terceiros', outsiders.length === 0, `${outsiders.length}`);

  return { ok: checks.every((c) => c.ok), checks };
}
