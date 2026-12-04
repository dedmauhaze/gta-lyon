/** Sonde ponctuelle (CI) : liste des matériaux CC0 ambientCG utiles aux façades lyonnaises. */
for (const q of ['facade', 'plaster', 'concrete wall', 'window', 'paving stones', 'asphalt', 'stone wall', 'roof tiles']) {
  const r = await fetch(`https://ambientcg.com/api/v2/full_json?type=Material&q=${encodeURIComponent(q)}&limit=40&include=downloadData`);
  const j: any = await r.json();
  console.log(`## ${q} (${j.numberOfResults})`);
  for (const a of j.foundAssets ?? []) {
    const dl = a.downloadFolders?.default?.downloadFiletypeCategories?.zip?.downloads?.map((d: any) => `${d.attribute}:${Math.round(d.size / 1e6)}Mo`).join(' ');
    console.log(`  ${a.assetId} | ${a.displayName} | ${(a.tags ?? []).slice(0, 6).join(',')} | ${dl ?? ''}`);
  }
}
export {};
