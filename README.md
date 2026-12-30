# PanoOne

PanoOne is a desktop app for building street-level imagery datasets. Select a study area, filter images by capture date and download them in batches. Open panoramas in the built-in 360° viewer.

[Download for Windows and macOS](https://fanrj3.github.io/PanoOne/en/) · [Documentation](https://fanrj3.github.io/PanoOne-docs/en/) · [中文文档](https://fanrj3.github.io/PanoOne-docs/) · [Releases](https://github.com/fanrj3/PanoOne/releases)

<a href="https://fanrj3.github.io/PanoOne/en/#film">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/panoone-film-still.webp">
    <img src="docs/images/panoone-film.webp" width="100%" alt="Watch PanoOne in 64 seconds — From the map to the street">
  </picture>
</a>

**Watch in [English](https://fanrj3.github.io/PanoOne/en/#film) · [观看中文宣传片](https://fanrj3.github.io/PanoOne/#film)**<br>
Subtitles · [Español](https://fanrj3.github.io/PanoOne/es/#film) · [हिन्दी](https://fanrj3.github.io/PanoOne/hi/#film) · [العربية](https://fanrj3.github.io/PanoOne/ar/#film) · [Credits](website/film/README.md)

## What you can do

- **Choose a study area.** Draw a boundary on the map or import a GeoJSON file.
- **Balance coverage.** Remove duplicate image IDs, group photos by year and keep the newest image in each grid cell. Save the result as a new version of your dataset.
- **Share downloads across computers.** Pair workers on your local network with a six-digit code. They can join a running Mapillary download in Automatic mode. The controller collects the files.
- **Work with Agent.** Ask a connected agent to run project tools in plain language. Try “Keep images from 2021 to 2025, remove duplicates and tell me how many are left.”

## From 30 records to 5 photos

<details>
<summary>查看中文流程图 · 从 30 条记录到 5 张街景照片</summary>

PanoOne 先采集元信息，再下载选中的影像。图中，六座城市的 30 条记录里有 5 条拍摄于 **2019 年**，都在纽约曼哈顿中城。PanoOne 只下载这 5 张照片，保留原始的 30 条记录。

![PanoOne 按拍摄年份筛选元信息，黄色路线上的 5 个点分别对应下方标有影像 ID 的街景照片](docs/images/PanoOne_zh.png)

照片由 smartmaper 拍摄，来自 Mapillary（[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)）。地图来自 OpenFreeMap、© OpenMapTiles 和 Natural Earth，数据 © [OpenStreetMap 贡献者](https://www.openstreetmap.org/copyright)。

</details>

PanoOne collects metadata before downloading photos. Of the 30 records from six cities in this example, only five match the capture year **2019**, all in Midtown Manhattan. PanoOne downloads those five photos and keeps all 30 original records.

![PanoOne filters records by capture year and links five stops on the yellow route to street photos labeled with their image IDs](docs/images/PanoOne_en.png)

Photos by smartmaper via Mapillary ([CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)). Maps by OpenFreeMap, © OpenMapTiles and Natural Earth, with data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

## Plugins

The desktop installer includes Mapillary and enables core metadata operations by default. Mapillary requires your own access token.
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
| [panoone.ops-core](https://github.com/the-bluespace/panoone.ops-core) | Metadata operations, bundled with the desktop app and embedded in the data engine |
| [panoone.autoremote](https://github.com/the-bluespace/panoone.autoremote) | Optional SSH transfers |

For optional plugins, use the install source `github:the-bluespace/panoone.gsv-depth` or
`github:the-bluespace/panoone.autoremote`. Review permissions before installing. Releases include SHA-256 checksums; they are not publisher-signed.

## Build from source

The public history starts at **0.7.0**.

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

For [0.7.3](docs/release/v0.7.3.md), run **Desktop release candidates** in GitHub Actions on the release commit.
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
