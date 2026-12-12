import { readPersistentInventory } from '../../service-runtime/agent/download-inventory.mjs';
import { imageHeader } from '../../service-runtime/agent/download-overview.mjs';

const [directory, entries, files] = process.argv.slice(2);
const value = await readPersistentInventory({ path: directory }, { deadline: performance.now() + 10000,
  limits: { entries: Number(entries), files: Number(files), directories: 1000 }, imageHeader, geographyDurationMs: 1000 });
console.log(JSON.stringify({ complete: value.complete, images: value.images, inspectedFiles: value.inspectedFiles,
  discoveredEntries: value.discoveredEntries, partialReasons: value.partialReasons }));
