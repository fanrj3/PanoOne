// Geo toolkit (design §13.2): region geometry, deterministic polygon tiling and
// point helpers for sources that collect over a region. Geometry runs on the
// vendored JSTS bundle in ./vendor, so the toolkit needs no npm packages.
export * from "./geo/region.mjs";
export * from "./geo/tiling.mjs";
export * from "./geo/points.mjs";
