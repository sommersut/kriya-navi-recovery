// Chain reads shared by the page and the scripts. Stateless, no secrets.
import { PINNED, quote, floorOf } from './verify.js';

/** Vault state: how much DEEP is left to distribute and how much VT still exists. */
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

/** Every StakeReceipt this account owns that belongs to the vault's farm and still has shares. */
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
      if (f.farm_id !== PINNED.FARM) continue;      // receipt from a different farm: skip
      const shares = BigInt(f.shares);
      if (shares > 0n) out.push({ id: o.data.objectId, shares });
    }
    cursor = page.hasNextPage ? page.nextCursor : null;
  } while (cursor);
  return out;
}

export { quote, floorOf };
