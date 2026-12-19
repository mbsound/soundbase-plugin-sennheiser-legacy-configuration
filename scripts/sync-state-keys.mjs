#!/usr/bin/env node
// Keep the manifest's extension state keys in step with what the families report.
//
//   node scripts/sync-state-keys.mjs           # rewrite soundbase-plugin.json
//   node scripts/sync-state-keys.mjs --check   # exit 1 if it is out of date
//
// Opens one simulator per model, builds its settings table and runs its extra
// reports, and records every `x.<id>.` key with its scope.

import { readFileSync, writeFileSync } from 'node:fs';
import { FAMILIES } from '../driver/families.js';

const manifestUrl = new URL('../soundbase-plugin.json', import.meta.url);
const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'));
const prefix = `x.${manifest.id}.`;
const keys = new Map([[`${prefix}model`, 'device'], [`${prefix}ipAddress`, 'device']]);
const conflicts = [];
const note = (key, scope, where) => {
  if (keys.has(key) && keys.get(key) !== scope) conflicts.push(`${key}: ${keys.get(key)} and ${scope} (${where})`);
  keys.set(key, scope);
};

for (const family of FAMILIES) {
  for (const model of family.models) {
    const sim = await family.simulate(model.id);
    const unit = family.createUnit({ host: '127.0.0.1', modelId: model.id, sim });
    try {
      await unit.open();
      for (const s of family.buildSettings(unit)) if (s.key.startsWith(prefix)) note(s.key, s.scope, model.id);
      family.reportExtras?.((key, value) => {
        if (key.startsWith(prefix)) note(key, value && typeof value === 'object' && 'channels' in value ? 'channel' : 'device', model.id);
      }, unit.status);
    } finally {
      await unit.close();
      await sim.stop();
    }
  }
}

if (conflicts.length) {
  console.error(`state keys reported with two scopes:\n  ${conflicts.join('\n  ')}`);
  process.exit(1);
}

const standard = manifest.stateKeys.filter((k) => typeof k === 'string');
const extension = [...keys].sort(([a], [b]) => a.localeCompare(b)).map(([key, scope]) => ({ key, scope, op: scope === 'channel' ? 'merge' : 'replace' }));
const next = [...standard, ...extension];
const same = JSON.stringify(next) === JSON.stringify(manifest.stateKeys);
if (process.argv.includes('--check')) {
  if (!same) {
    console.error('soundbase-plugin.json stateKeys are out of date: run `npm run state-keys`');
    process.exit(1);
  }
  console.log(`state keys up to date (${extension.length} extension keys)`);
} else {
  manifest.stateKeys = next;
  writeFileSync(manifestUrl, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${same ? 'unchanged' : 'updated'}: ${extension.length} extension keys`);
}
process.exit(0);
