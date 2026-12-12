import crypto from "node:crypto";
import { statfsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";

export const OUTPUT_DISK_FULL_MESSAGE = "下载目标磁盘空间不足。请释放空间后继续原任务。";

export function outputVolumeFull(outputDir) {
  if (!outputDir) return false;
  try {
    return statfsSync(outputDir).bavail === 0;
  } catch {
    // The destination may not exist yet. Its normal write path reports access errors.
    return false;
  }
}

export async function ensureControllerOutputWritable(outputDir) {
  const probe = join(
    outputDir,
    `.panoon-write-test-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    await mkdir(outputDir, { recursive: true });
    await writeFile(probe, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    const reason = String(error?.code ?? error?.message ?? error);
    throw new Error(`controller cannot write options.outputDir (${outputDir}): ${reason}`);
  } finally {
    await rm(probe, { force: true }).catch(() => {});
  }
}

export function parseCsvManifest(text) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      record.push(field);
      field = "";
      if (record.some((value) => value !== "")) records.push(record);
      record = [];
    } else {
      field += char;
    }
  }
  if (field || record.length) {
    record.push(field);
    if (record.some((value) => value !== "")) records.push(record);
  }
  if (records.length < 2) return [];
  const headers = records.shift().map((header) => header.trim());
  return records.map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])));
}

export async function writeDistributedArtifact(job, task, rawArtifactName, bytes, expectedSha256, timestamp) {
  const relativeName = sanitizeRelativeArtifactName(decodeURIComponent(String(rawArtifactName ?? "")));
  if (!relativeName) throw new Error("artifact name is required.");
  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 && expectedSha256 !== actualSha256) {
    throw new Error("artifact checksum mismatch.");
  }
  const binding = /\.(?:jpe?g|png|webp|avif|tiff?)$/i.test(relativeName) && job.options.autoRemote;
  const destination = binding ? binding.cache : job.options.outputDir;
  // Workers may reuse the same filename for different bytes. Keep each version until the NAS acknowledges it.
  let cacheName;
  if (binding) {
    const key = crypto.createHash("sha256").update(relativeName).update(actualSha256).digest("hex");
    cacheName = `objects/${key.slice(0, 2)}/${key}${extname(relativeName)}`;
  }
  const finalPath = join(destination, cacheName ?? relativeName);
  const tempPath = join(destination, `.panoon-upload-${crypto.randomUUID()}.tmp`);
  await mkdir(dirname(finalPath), { recursive: true });
  await mkdir(dirname(tempPath), { recursive: true });
  try {
    await writeFile(tempPath, bytes);
    await rename(tempPath, finalPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
  const artifact = {
    name: relativeName,
    path: finalPath,
    ...(cacheName && { cacheName }),
    bytes: bytes.length,
    sha256: actualSha256,
    uploadedAtMillis: timestamp,
  };
  task.uploads = [...(task.uploads ?? []), artifact];
  task.updatedAtMillis = timestamp;
  job.updatedAtMillis = timestamp;
  return artifact;
}

export function sanitizeRelativeArtifactName(value) {
  return value
    .replace(/\\/g, "/")
    .split("/")
    .map((part) => part.trim().replace(/[:*?"<>|]/g, "_"))
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
}
