import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export function collectRuntimeSymbols(repoRoot, buildId, targetRoot, platform, binaries) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId)) throw new Error("buildId 格式无效");
  const directory = join(repoRoot, "build/symbols", buildId, "rust");
  mkdirSync(directory, { recursive: true });
  const files = [];
  for (const name of binaries) {
    if (platform === "win32") {
      const filename = `${name.replaceAll("-", "_")}.pdb`;
      const source = join(targetRoot, filename);
      if (!existsSync(source)) throw new Error(`缺少 Rust 调试符号文件：${source}`);
      copyFileSync(source, join(directory, filename)); files.push(filename);
    } else {
      const source = join(targetRoot, name);
      const filename = platform === "darwin" ? `${name}.dSYM` : `${name}.debug`;
      const args = platform === "darwin" ? [source, "-o", join(directory, filename)]
        : ["--only-keep-debug", source, join(directory, filename)];
      const result = spawnSync(platform === "darwin" ? "dsymutil" : "objcopy", args, { encoding: "utf8" });
      if (result.status !== 0) throw new Error(`保存 Rust 调试符号失败：${result.stderr || result.error}`);
      files.push(filename);
    }
  }
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ buildId, platform, files }, null, 2));
  return directory;
}
