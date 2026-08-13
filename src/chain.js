// Leituras da cadeia usadas pela página e pelos scripts. Sem estado, sem segredos.
import { PINNED, quote, floorOf } from './verify.js';

/** Estado do cofre: quanto DEEP resta para distribuir e quanto VT ainda existe. */
export async function vaultState(client) {
  const o = await client.getObject({ id: PINNED.VAULT, options: { showContent: true } });
  const vtSupply = BigInt(o.data.content.fields.vt_treasury_cap.fields.total_supply.fields.value);

  let finalAssets = 0n;
  const rewards = {};
  const df = await client.getDynamicFields({ parentId: PINNED.VAULT });
  for (const d of df.data) {
    const key = JSON.stringify(d.name);
    if (/FinalAssetsKey/.test(key)) {
      const x = await client.getDynamicFieldObject({ parentId: PINNED.VAULT, name: d.name });
      finalAssets = BigInt(x.data.content.fields.value);
    } else if (/WindDownRewardKey/.test(key)) {
      const x = await client.getDynamicFieldObject({ parentId: PINNED.VAULT, name: d.name });
      const coin = (d.objectType.match(/<(.+)>/) || [])[1] ?? '?';
      rewards[coin.split('::').pop()] = x.data.content.fields.value;
    }
  }
  return { finalAssets, vtSupply, rewards };
}

/** Todos os StakeReceipt desta conta que pertencem ao farm do cofre e ainda têm cotas. */
export async function findReceipts(client, owner) {
  const out = [];
  let cursor = null;
  do {
    const page = await client.getOwnedObjects({
      owner, filter: { StructType: PINNED.RECEIPT_T },
      options: { showContent: true }, cursor, limit: 50,
    });
    for (const o of page.data) {
      const f = o.data?.content?.fields;
      if (!f) continue;
      if (f.farm_id !== PINNED.FARM) continue;      // recibo de outro farm: ignora
      const shares = BigInt(f.shares);
      if (shares > 0n) out.push({ id: o.data.objectId, shares });
    }
    cursor = page.hasNextPage ? page.nextCursor : null;
  } while (cursor);
  return out;
}

export { quote, floorOf };
