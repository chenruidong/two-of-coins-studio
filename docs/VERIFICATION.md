# Two Of Coins Studio 3.0.0 verification

Verified December 14, 2026 on Apple silicon with macOS 14 or later as the deployment target.

## Automated checks

- `node --test tests/*.test.cjs`: 117 passing core, frontend, cut-review, cut-timing, localization, and multi-speaker tests (`tests/multispeaker.test.cjs` covers 2- and 3-speaker sync-locked projects, non-ripple deletion, cut review without shifting tracks, strict sync-lock rejection in both data model and GUI, mute/solo & reference export exclusion, pre-roll trimming, speaker-filtered transcripts, speaker-labeled subtitles, and the setup/sync dialog).
- `scripts/test-sync.sh`: native `AudioSyncTests.swift` passes 2-speaker and 3-speaker simultaneous clap detection (< 5 ms error) and 48 kHz AAC Zoom reference correlation (< 15 ms error across mixed 44.1 kHz / 48 kHz files, including negative pre-roll offsets).
- `scripts/test-language.sh`: native names, menus, variable messages, saved preference and language validation pass, and all 86 new multi-speaker EN/ZH labels match between `i18n.js` and `zh.json`.
- `scripts/test-transcriber.sh`: legacy model reuse, explicit selection, persistence across app versions, integrity verification, cancellation, retained downloads, parser/timing and audio conversion checks pass.
- `scripts/test-cut-timing.sh`: native source activity and clock, silence, right-only/opposite-phase stereo and malformed timing checks pass. All five accompanying source-mapping/activity tests pass.
- The packaged native executable's `--self-test` passes waveform extraction, timeline gaps/reordering, overlapping tracks, fades, WAV/M4A rendering, original-source overwrite protection, and 3-speaker non-ripple merged WAV rendering.
- App and helper signatures verify with `codesign --verify --deep --strict`. The packaged web assets match source byte for byte.

## Bilingual 2- & 3-speaker development datasets and real dataset checks

- **Mixed Mandarin/English 2- & 3-speaker dev datasets** (`.build/test-datasets/bilingual_dev/`, ignored by Git):
  - Clap sync: 0.00 ms offset error on both 2-speaker and 3-speaker sets.
  - Zoom AAC reference correlation: 0.1 ms inter-speaker error (13.1 ms including container priming relative to AAC reference) on both 2-speaker and 3-speaker sets.
  - Bundled `whisper-cli` (`ggml-large-v3-turbo.bin`) transcription, bilingual filler detection (`然后`, `就是`), non-ripple deletion via `deleteProjectRanges`, sync-lock validation, speaker-labeled SRT export, and merged WAV/M4A rendering (excluding the reference track) all succeeded.
- **Real 3-speaker podcast recording check** (private 2-hour local recording, excluded from Git):
  - Full Part-1 Clap sync (`--sync-audio`): detected all three real claps as candidate #1 across the three speaker tracks.
  - Full Part-1 Zoom correlation sync (`--sync-audio` against combined Zoom reference): accepted 21/21 fine alignment windows across all three 2-hour recordings (including linear decoding of VBR MP3 tracks, sub-15 ppm to ~60 ppm clock drift tracking, and 4.6x–17.6x correlation confidence).
  - End-to-end 2-minute synchronized real-audio excerpt: passed both Clap and Zoom sync, local Whisper transcription, 9 real filler removals (`就是`, `然后`) in place without shifting subsequent audio, `StudioCore.validate` sync-lock verification, and merged WAV/M4A export (excluding the Zoom reference track).

## Package

`dist/Two-Of-Coins-Studio-3.0.0-arm64.dmg` passes `hdiutil verify` and has an Applications link. Model weights, private recordings, development fixtures and thread records are excluded from the package and Git source publication.

SHA-256: `fc01c48954d6afd61f46b00cf3c6eaca13f75390425250324462657ec12eb8cd`

The build is ad-hoc signed. Developer ID signing, Apple notarization, Intel builds and older macOS versions were not verified.
