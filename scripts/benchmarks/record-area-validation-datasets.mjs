import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  AREA_VALIDATION_DATASET_DIRECTORY,
  buildAreaValidationManifest,
  buildMockedAreaValidationDatasets,
  loadRecordedAreaValidationSuite,
  renderAreaValidationReadme,
  serializeAreaValidationDataset,
  serializeAreaValidationManifest,
} from "./area-validation-datasets.mjs";

export function recordAreaValidationDatasets({ directory = AREA_VALIDATION_DATASET_DIRECTORY } = {}) {
  const datasets = buildMockedAreaValidationDatasets();
  const manifest = buildAreaValidationManifest(datasets);
  const files = new Map();
  for (const dataset of datasets) {
    files.set(`${dataset.datasetId}.json`, serializeAreaValidationDataset(dataset));
  }
  files.set("manifest.json", serializeAreaValidationManifest(manifest));
  files.set("README.md", Buffer.from(renderAreaValidationReadme(manifest), "utf8"));

  mkdirSync(directory, { recursive: true });
  const existing = existsSync(directory) ? readdirSync(directory).filter((name) => !name.startsWith(".")) : [];
  const unexpected = existing.filter((name) => !files.has(name));
  if (unexpected.length > 0) {
    throw new Error(`Validation dataset directory contains unexpected files: ${unexpected.sort().join(", ")}`);
  }
  for (const [name, bytes] of files) atomicWrite(path.join(directory, name), bytes);
  loadRecordedAreaValidationSuite({ directory });
  return manifest;
}

function atomicWrite(filePath, bytes) {
  const temporary = `${filePath}.tmp-${process.pid}`;
  let descriptor = null;
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    descriptor = openSync(temporary, "r");
    try {
      fsyncSync(descriptor);
    } catch (error) {
      if (!["EPERM", "EINVAL", "ENOTSUP"].includes(error?.code)) throw error;
    }
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, filePath);
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const manifest = recordAreaValidationDatasets();
  process.stdout.write(
    `area validation datasets recorded: ${manifest.summary.datasetCount} datasets in ${AREA_VALIDATION_DATASET_DIRECTORY}\n`,
  );
}
