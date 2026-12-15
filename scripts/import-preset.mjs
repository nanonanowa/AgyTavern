import fs from 'node:fs';
import path from 'node:path';
import { TavernStore } from '../dist/shared/storage.js';
import { parseStPresetFile } from '../dist/shared/st-importer.js';

const inputPath = process.argv[2];
if (!inputPath) {
  console.error('Usage: npm run import:preset -- <path-to-st-openai-preset.json>');
  process.exit(1);
}

const presetPath = path.resolve(inputPath);
if (!fs.existsSync(presetPath)) {
  console.error(`Preset not found: ${presetPath}`);
  process.exit(1);
}

const store = new TavernStore();
const parsed = parseStPresetFile(presetPath);
const saved = store.savePreset(parsed);
store.saveConfig({ activePresetId: saved.id });

console.log(`Imported preset "${saved.name}" (id=${saved.id}) with ${saved.modules.length} toggleable modules:`);
for (const m of saved.modules) {
  console.log(`  - [${m.placement}] (${m.category}) ${m.name} (${m.content.length} chars)`);
}
