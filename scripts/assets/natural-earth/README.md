# Natural Earth land data

Source: Natural Earth, 1:110 million land polygons, GeoJSON distribution.

- Upstream: <https://github.com/nvkelso/natural-earth-vector>
- Revision: `ca96624a56bd078437bca8184e78163e5039ad19`
- File: `geojson/ne_110m_land.geojson`
- Downloaded: 2026-11-09
- SHA-256: `9e0729ee253ca7d7a5c4ae9395fb1902264c5377c52e224d13dd85010e2835d9`
- Terms: <https://www.naturalearthdata.com/about/terms-of-use/>

Natural Earth's terms state: "All versions of Natural Earth raster + vector map
data found on this website are in the public domain. You may use the maps in any
manner, including modifying the content and design, electronic dissemination,
and offset printing." They also state: "No permission is needed to use Natural
Earth. Crediting the authors is unnecessary."

PanoOne retains the source and attribution for reproducibility. It makes no
claim that these generalized coastlines describe a jurisdiction's boundaries.

`node scripts/geo/generate-world-dots.mjs` samples these real polygons to produce
the offline point mask in `src/assets/geo/world-land-dots.json`. Projection is
equirectangular with longitude -180…180 and latitude -60…85. Antarctica is outside
the displayed crop. Holes are excluded through point-in-polygon tests; mainland
contours are never hand drawn. The generated asset is one SVG path at runtime.

No package, map tiles, CDN, geographic lookup or network is needed at runtime.

The same revision's `geojson/ne_110m_admin_0_countries.geojson` provides optional
offline country labels (SHA-256
`6866c877d39cba9c357620878839b336d569f8c662d3cfab4cb1dbe2d39c977f`).
The generator retains ISO_A2_EH identifiers and Polygon rings, rounded to 0.01°,
with a bounding box per polygon. It does not hand draw or infer coastlines.
`Intl.DisplayNames` localizes matched country/region codes; positions that do not
fall in a generalized polygon retain their observed latitude/longitude label.
This is a low-resolution display aid, not an authoritative boundary lookup.
