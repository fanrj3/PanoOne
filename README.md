# PanoOne

A desktop workspace for finding, collecting and processing street-level imagery. The public history starts at **0.7.0**.

[Documentation](https://fanrj3.github.io/PanoOne-docs/en/) · [中文文档](https://fanrj3.github.io/PanoOne-docs/)

**PanoOne in 64 seconds** · [Watch in English](https://fanrj3.github.io/PanoOne/en/#film) · [观看中文宣传片](https://fanrj3.github.io/PanoOne/#film) · [Video credits](website/film/README.md)

## Plugins

The desktop installer includes Mapillary, which requires your own access token.
Google Street View is the first recommendation under Plugins. Install it separately to enable this source.
The Marketplace reads the [public plugin index](https://github.com/the-bluespace/panoone-plugin-index).
It falls back to the bundled catalog offline and checks the selected package against the index before requesting approval.
The Plugins page shows the GitHub repository and version for each bundled or GitHub-installed plugin.

See the [source plugin guide](docs/guides/source-settings.md) and the
[local JPEG example](examples/local-images/README.md) to add a source and its download settings.

| Repository | Role |
| --- | --- |
| [panoone.gsv](https://github.com/the-bluespace/panoone.gsv) | Google Street View, recommended download |
| [panoone.mapillary](https://github.com/the-bluespace/panoone.mapillary) | Mapillary, bundled |
| [panoone.gsv-depth](https://github.com/the-bluespace/panoone.gsv-depth) | Optional depth decoding |
| [panoone.ops-core](https://github.com/the-bluespace/panoone.ops-core) | Metadata operations (also embedded in the data engine) |
| [panoone.autoremote](https://github.com/the-bluespace/panoone.autoremote) | Optional SSH transfers |

For optional plugins, use the install source `github:the-bluespace/panoone.gsv-depth` or
`github:the-bluespace/panoone.autoremote`. Review permissions before installing. Releases include SHA-256 checksums; they are not publisher-signed.

## Build from source

Use Git, Node.js 24+, npm, Python 3.12 and stable Rust. Desktop builds also need Tauri v2 system prerequisites.

```sh
git clone --recurse-submodules https://github.com/fanrj3/PanoOne.git
cd PanoOne
npm ci
npm ci --prefix service-runtime --install-links --ignore-scripts
npm run test:release
npm run build
```

For an existing checkout, run `git submodule update --init --recursive` after switching revisions, then `npm run prepare`.
Edit sources in `extensions/<id>/plugin`, not the generated `plugins/` directory. Development and tests use all five pinned packages.
The desktop resource list is in `src-tauri/tauri.conf.json`.

Run `npm run tauri -- dev` for desktop development. The first run prepares the sidecars and downloads the pinned Python runtime.
Use `npm run tauri -- build --no-bundle` for an unsigned local build. Signed distribution builds require a separate updater signing key.

## Desktop updates

For [0.7.2](docs/release/v0.7.2.md), run **Desktop release candidates** in GitHub Actions on the release commit.
Both jobs use the same version tag locally and leave the updater key on the signing machine.
Verify the run's full commit ID, download the two artifacts into an empty directory outside this checkout,
and extract them into `windows-x86_64/` and `darwin-aarch64/`. From the same clean commit, set
`PANOON_SIGNING_PRIVATE_KEY_PATH` to the existing Tauri signing key, then run:

```sh
node scripts/release/sign-candidates.mjs <release-directory>
```

The command checks the commit and hashes for both builds before signing. It verifies all three signatures
and writes `latest.json` and `SHA256SUMS.txt`. Attach the checksums, update feed, binaries and signatures
to the release draft. Keep the two build manifests in the artifact directories.

### Building on the signing machines

Run `npm run release:windows` and `npm run release:mac` on their respective hosts at the same clean version tag.
Gather the resulting `windows-x86_64/` and `darwin-aarch64/` directories, including their `manifest.json` files,
under one release directory. From that same checkout, run:

```sh
node scripts/release/github-updater.mjs <release-directory>
```

This verifies both builds, file hashes and Tauri signatures before writing a single `latest.json`.
Attach it, the NSIS installer, `PanoOne.app.tar.gz`, their `.sig` files and the DMG as flat assets of the
[fanrj3/PanoOne release](https://github.com/fanrj3/PanoOne/releases) tagged `v<version>`.
Publish the draft as the latest stable release only when all assets are present. Clients read
`https://github.com/fanrj3/PanoOne/releases/latest/download/latest.json`.
