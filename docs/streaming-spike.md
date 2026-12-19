# Locked-screen streaming spike (historical)

This document preserves historical notes from the removed server-side continuous-MP3 streaming architecture (Kokoro and Pocket TTS Python services with FFmpeg encoding). The current implementation runs Pocket TTS directly in the user’s browser; see [architecture](architecture.md) and [experiments](experiments.md).

## Historical findings retained

- Mobile browsers (Android/Brave) suspend background timers and can reclaim tabs; keep-alive `<audio>` playback and Media Session metadata improve lock-screen control integration.
- Reload recovery must restore saved reading state paused and require explicit **Resume** rather than autoplaying on load.
- Physical device acceptance remains necessary for verifying locked-screen and background playback behavior on real phones.
