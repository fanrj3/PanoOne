# Startup earth media

`earth-loop.mp4` is the 67-second H.264 loop cropped from source seconds
36–103 of the supplied video `earth-full.mp4`.
The indistinct opening and the final Bilibili outro are excluded from the
packaged asset.

`earth-poster.webp` is a static frame at source second 62 (26 s into the clip), exported with local FFmpeg
for reduced-motion and media-failure fallback. Each startup window chooses a
random whole-second playback position in the cropped clip, leaving at least five
seconds before its first loop. Opening a project or restoring window focus keeps
the current playback position. The poster stays visible until the first decoded
video frame after seeking; unsupported seeking falls back to playing the clip.
Both assets are bundled locally; no media host is contacted.
In Tauri, the clip is read into a local Blob URL because WebView2's embedded
asset protocol exposes no seekable range. The Blob is released with its startup
surface; reduced-motion users keep the poster without loading the video.

The supplied page's ordered Bayer 4×4 Dither algorithm is implemented in
`src/lib/earthDither.ts`: original colors, sampling strength 70,
size 8 (3px blocks), spacing 8 (one block per Bayer cell). The startup surface
uses a dark blue scrim instead of the supplied page's theme-colored mask, as
requested in the subsequent color refinement. Branding uses a transparent
derivative of the existing icon with only the gray paper region removed;
the application/installer icon remains unchanged.
