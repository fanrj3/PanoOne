# PanoOne

A desktop workspace for finding, collecting and processing street-level imagery. The public history starts at **0.7.0**.

## Plugins

The desktop installer includes Google Street View and Mapillary. Mapillary requires your own access token.
The Plugins page shows the GitHub repository and version for each bundled or GitHub-installed plugin.

See the [source plugin guide](docs/guides/source-settings.md) and the
[local JPEG example](examples/local-images/README.md) to add a source and its download settings.

| Repository | Role |
| --- | --- |
| [panoone.gsv](https://github.com/the-bluespace/panoone.gsv) | Google Street View, bundled |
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
