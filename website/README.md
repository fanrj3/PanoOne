# PanoOne download page

The GitHub Pages workflow builds five static pages from the latest stable GitHub release.
Simplified Chinese is served at the site root. English, Spanish, Hindi and Arabic use
`en/`, `es/`, `hi/` and `ar/`. The language disclosure works with ordinary links and
supports keyboard navigation. UI strings live in `languages.mjs`. The same language
indices apply to all map labels and photo descriptions in `cities.mjs`.
All versions initially display New York, Midtown Manhattan, point 4.
The first frame, map marker and sharing image use the same sample.
Both installers, the macOS update archive, their signatures and the update metadata must
be present. Browser visits do not require API access or a GitHub account.

Run the following from the repository root with Node.js 24 and GitHub CLI.

```sh
npm ci --prefix website --ignore-scripts
node website/build.mjs
```

For an offline build, pass the path to a saved GitHub `releases/latest` API response as the
first argument. The output in `website/dist` is ready to serve as static files.
Chinese pages link to Chinese documentation. All other pages use English documentation in
[PanoOne-docs](https://github.com/fanrj3/PanoOne-docs).
The project screenshots come from that repository's `public/images/block*.png`.
The Manhattan caption uses the centre of the sample boundary in `public/downloads/manhattan.json`.

## Interactive street sample

The five perspective photos show Route 17 in Saitama, Japan.
[rsnaru](https://www.mapillary.com/app/user/rsnaru) photographed them on 2023-12-28.
PanoOne downloaded the 2048 × 1536 JPEGs from Mapillary. The files are unchanged.
Each image is licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The attribution on the page links to the selected photo and its creator.

- [Point 1](https://www.mapillary.com/app/?focus=photo&pKey=1325689235505015) at 10:34:03 JST (`images/saitama.jpg`)
- [Point 2](https://www.mapillary.com/app/?focus=photo&pKey=1078967987171360) at 10:34:33 JST (`images/1078967987171360.jpg`)
- [Point 3](https://www.mapillary.com/app/?focus=photo&pKey=843276654685249) at 10:36:06 JST (`images/843276654685249.jpg`)
- [Point 4](https://www.mapillary.com/app/?focus=photo&pKey=3987666204826661) at 10:36:30 JST (`images/3987666204826661.jpg`)
- [Point 5](https://www.mapillary.com/app/?focus=photo&pKey=2007031516400469) at 10:37:00 JST (`images/2007031516400469.jpg`)

The other 25 Mapillary frames use 1280-pixel renditions from
[Wikimedia Commons](https://commons.wikimedia.org/wiki/Category:Images_from_Mapillary),
also under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The Commons page IDs, Mapillary image IDs, creator handles, geographic positions and capture
timestamps are recorded in `cities.mjs`. The page links to the selected photo, its creator
and the corresponding Commons record. The 4:3 preview centre-crops wider photographs.
The enlarged view shows the full supplied frame.

| Location | Creator | Commons files in point order |
| --- | --- | --- |
| Sydney | [jlstudio](https://www.mapillary.com/app/user/jlstudio) | [1](https://commons.wikimedia.org/?curid=182545080) · [2](https://commons.wikimedia.org/?curid=182545119) · [3](https://commons.wikimedia.org/?curid=182545158) · [4](https://commons.wikimedia.org/?curid=182545195) · [5](https://commons.wikimedia.org/?curid=182545231) |
| New York | [smartmaper](https://www.mapillary.com/app/user/smartmaper) | [1](https://commons.wikimedia.org/?curid=200383418) · [2](https://commons.wikimedia.org/?curid=200383508) · [3](https://commons.wikimedia.org/?curid=200383559) · [4](https://commons.wikimedia.org/?curid=200383580) · [5](https://commons.wikimedia.org/?curid=200383748) |
| Buenos Aires | [kaartcam](https://www.mapillary.com/app/user/kaartcam) | [1](https://commons.wikimedia.org/?curid=182290033) · [2](https://commons.wikimedia.org/?curid=182290073) · [3](https://commons.wikimedia.org/?curid=182290096) · [4](https://commons.wikimedia.org/?curid=182290114) · [5](https://commons.wikimedia.org/?curid=182290138) |
| London | [wasd42](https://www.mapillary.com/app/user/wasd42) | [1](https://commons.wikimedia.org/?curid=195394276) · [2](https://commons.wikimedia.org/?curid=195394691) · [3](https://commons.wikimedia.org/?curid=195394801) · [4](https://commons.wikimedia.org/?curid=195394241) · [5](https://commons.wikimedia.org/?curid=195394591) |
| Nairobi | [reggie](https://www.mapillary.com/app/user/reggie) | [1](https://commons.wikimedia.org/?curid=182829484) · [2](https://commons.wikimedia.org/?curid=182829504) · [3](https://commons.wikimedia.org/?curid=182829514) · [4](https://commons.wikimedia.org/?curid=182829523) · [5](https://commons.wikimedia.org/?curid=182829536) |

The world selector uses [Natural Earth land polygons](https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/).
The local maps use [OpenFreeMap](https://openfreemap.org/), © [OpenMapTiles](https://www.openmaptiles.org/),
data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
Each route uses its own 940 × 1410 SVG grid projected from Web Mercator. Angles, scale
bars, track points and markers are stored with their matching artwork. Regenerate these
together if changing the extent. Some maps rotate to fit the route. The arrow indicates north.
Photos load on demand. No external map requests or API credentials are required in the browser.
Sample cities illustrate particular captures. Actual availability depends on the provider.

## Typography and motion

BudouX inserts word boundaries into Simplified Chinese headings at build time.
Keep the language-specific markup in `page.mjs` and the CSS scoped to the appropriate language.
The city tour advances after 7.4 seconds in view. Manual selection stops it. Users who
prefer reduced motion start with a static view and can opt into a tour without transitions.

## Other assets

The Manhattan illustration is decorative. The screenshot shows the application.

Fraunces and a subset of Noto Serif SC 2.02 (Atlas Headings) are self-hosted with
their OFL notices in `fonts/`. When translating a new heading, include any new
Chinese characters in the subset. The browser falls back to local fonts for other text.

For the initial deployment, set the PanoOne repository's Pages source to GitHub Actions
and run **Publish download page** on `main`. Later releases and website changes trigger
a rebuild automatically. Only `website/dist` is deployed.
