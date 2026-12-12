# Chat material assets

- `inter-latin-variable.woff2`: Inter, saved unmodified from Fontsource's CDN:
  https://cdn.jsdelivr.net/fontsource/fonts/inter:vf@latest/latin-wght-normal.woff2.
  Upstream license: https://github.com/google/fonts/blob/main/ofl/inter/OFL.txt;
  saved as `Inter-OFL.txt`.
- `pixelify-latin-variable.woff2`: Pixelify Sans, saved unmodified from
  https://cdn.jsdelivr.net/fontsource/fonts/pixelify-sans:vf@latest/latin-wght-normal.woff2.
  Upstream license: https://github.com/google/fonts/blob/main/ofl/pixelifysans/OFL.txt;
  saved as `PixelifySans-OFL.txt`.
- Both fonts use the existing application CJK fallback for Chinese and Japanese.
  Copies of their OFL texts ship in `public/licenses/` with the built frontend.
- `cirrus-sky.webp`: locally rendered cloud layer from the raymarch formula in
  the user-requested kubai-message-bubbles skill. `cirrus-sky.rs` is its
  reproducible CPU renderer. The runtime loads one 32 KB image and does not
  perform per-frame raymarching or fetch assets from a remote service.

Downloaded/generated 2026-11-07.

Material values and motion follow the kubai-message-bubbles design.
Surrounding controls use official shadcn primitives. Tabs and Input Group were
retrieved from the official `radix-nova` registry; only import aliases changed:
https://ui.shadcn.com/r/styles/radix-nova/tabs.json and
https://ui.shadcn.com/r/styles/radix-nova/input-group.json.
