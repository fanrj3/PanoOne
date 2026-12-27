# Startup earth media

The 67-second silent source clip is stored in
`scripts/assets/startup/earth-source.mp4`. It spans seconds 36–103 of the
supplied video, excluding the opening and outro.

The shipped `earth-loop.mp4` has the ordered 4×4 Bayer dither baked into the
frames. A 356×200 grid gives approximately 3 CSS pixels per cell at the default
window size. Each cell occupies 2×2 encoded pixels to align with the H.264
chroma grid. The last second blends into the opening horizon. The WebView
scales the video to cover the window and keeps playing it behind the loading
card without reading pixels back into JavaScript. The dark blue scrim is CSS.

The window picks a random whole second once, leaving at least five seconds
before the first loop. The desktop player uses a local Blob URL for seeking
on WebView2. Hidden windows pause playback. Losing focus alone keeps a visible window
playing. The poster
(`earth-poster.webp`, frame at 26 seconds) is shown until playback starts,
when motion is disabled and when the video is unavailable.

To regenerate both files from the repository root, run
`node scripts/assets/prepare-startup-earth.mjs` with FFmpeg (libx264) and
cwebp installed. Regular builds use the checked-in media.
