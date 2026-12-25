import { constants } from "node:fs";
import { copyFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PluginError, runPlugin } from "../../sdk/node/src/index.mjs";

const directory = fileURLToPath(new URL("./images/", import.meta.url));
const images = new Map();
for (const file of await readdir(directory, { withFileTypes: true })) {
  if (file.isFile() && file.name.endsWith(".jpg")) images.set(file.name.slice(0, -4), file.name);
}

runPlugin({
  methods: {
    "source.parseIds"({ text }) {
      const ids = new Set(), invalid = [];
      let duplicates = 0;
      for (const [index, source] of text.split(/\r?\n/).entries()) {
        const id = source.trim();
        if (!id) continue;
        if (!images.has(id)) invalid.push({ line: index + 1, source, reason: "not_found" });
        else if (ids.has(id)) duplicates++;
        else ids.add(id);
      }
      return { ids: [...ids], invalid, duplicates };
    },
    "source.lookup"({ namespace, ids }) {
      const records = [], missing = [];
      for (const id of ids) {
        if (!images.has(id)) missing.push({ id, reason: "not_found" });
        else records.push({ id, source: namespace, original_filename: images.get(id) });
      }
      return { records, missing };
    },
    "source.resolve"({ assets, acquireSettings }) {
      if (assets.length !== 1 || assets[0].kind !== "image") throw new PluginError("unsupported", "仅支持 JPEG 图片");
      return { templates: [{
        planVersion: 1, asset: { kind: "image" }, stages: [], fetch: { strategy: "plugin" },
        output: { template: "coalesce(settings.namingTemplate, '{source_id}.jpg')" },
        existing: { rendered: { sizeCheck: "file.width > 0 && file.height > 0" } },
        postprocess: acquireSettings.plugin?.checksum === false ? [] : [{ op: "checksum" }],
      }] };
    },
    async "source.acquire"({ record, outputPath }, { signal }) {
      signal.throwIfAborted();
      const name = images.get(record.id);
      if (!name) throw new PluginError("not_found", "图片集内没有此 ID");
      await copyFile(join(directory, name), outputPath, constants.COPYFILE_EXCL);
      return { files: [outputPath], metadata: { contentType: "image/jpeg" } };
    },
  },
});
