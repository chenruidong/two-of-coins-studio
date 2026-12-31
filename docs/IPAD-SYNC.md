# Two Of Coins Studio for iPad & Mac ↔ iPad iCloud Sync

Two Of Coins Studio includes a dedicated iPadOS app (`TwoOfCoinsStudio.xcodeproj`, target `TwoOfCoinsStudioiPad`) that shares the same AVFoundation audio engine, project store, and web editing workspace with the macOS app.

## iPad Feature Judgement Calls

The iPad app starts from the full Two Of Coins Studio feature set and adapts interaction ergonomics for touch, Apple Pencil, and Magic Keyboard while leaving out capabilities that do not fit iPadOS:

### Included on iPad
- **Playback & Transport**: Full multi-track playback via `AVFoundation` + `MTAudioProcessingTap` (`AVAudioSession` configured for `.playback` / `.spokenAudio` with headphone disconnect & interruption pause and background audio support), scrubbing, ±15s/+30s skip, 0.5×–2.0× speed control, cursor snap, and segment magnet.
- **One-Tap Mute / Unmute & Segment Editing**: Top studio bar and single-clip quick actions for toggling segment mutes on/off (even directly at the playhead without prior selection), starring segments, splitting, deleting, grouping/ungrouping, copying/pasting, sliding segments, adjusting fade/gain, and trimming boundaries with wider touch edge handles.
- **Touch-First Timeline Ergonomics**:
  - Default **Pan** mode for finger touch (smooth horizontal/vertical scrolling), with a one-tap **Select** toggle for box-selecting segments across tracks (Apple Pencil and trackpad select directly).
  - Two-finger **pinch-to-zoom** on the timeline, double-tap to move the playhead, and **long-press** (450 ms with haptic feedback) on segments or transcript words to open context menus.
  - Responsive panels: Resource Library collapses by default on iPad to maximize timeline width, and narrow/portrait layouts present panels as slide-over drawers.
- **Transcript Editing & Cut Review**: Full word-linked transcript browsing, phrase search, filler filtering, word locking, A/B Original vs. Edited auditioning, ±10 ms / ±50 ms boundary nudges, and subtitle export (`TXT`, `SRT`, `VTT`) for transcripts synced from Mac.
- **Mixing & Audio Tools**: Track mute (`M`), playback-only monitor solo (`🎧`), track gain, local volume regions (`◫`), silence removal, mic bleed suppression, collapse dead air, multi-speaker sync, audio preprocessing (kept strictly local), and WAV/M4A audio export via Files.

### Left Out on iPad
- **Local Whisper Transcription & Multi-GB Model Downloads (`whisper-cli`)**: iPadOS does not permit spawning child binaries and multi-GB Whisper `large-v3` weights exceed comfortable iPad memory/battery budgets. Run transcription once on Mac — the resulting lightweight word-timed transcripts (`transcripts/*.json`) sync automatically over iCloud to iPad.
- **macOS Desktop-Only Chrome**: Replaced Finder/menu-bar actions (`Reveal in Finder`, macOS `NSSavePanel`) with a dedicated iPad studio toolbar (including **Save As…** to name and save projects into iCloud Drive), Projects & iCloud browser, Files document pickers, and Local Source Audio Copies manager.

## How Mac ↔ iPad Sync Works

Raw podcast recordings stay **out of iCloud**; only lightweight edits sync via iCloud:

1. **On Mac**:
   - Open or create an episode and transcribe on Mac as usual.
   - Choose **File → Sync Project to iCloud** (or click **☁ iCloud Sync** in the left sidebar footer).
   - Mac publishes only lightweight project data (`project.podcaststudio`, `transcripts/*.json`, `sync.json`, `audio-processing.json`, compact binary `cache/peaks/*.u16`, and `history.jsonl`) to the shared iCloud sync folder (`iCloud Drive / Two Of Coins Studio / projects/`). Raw recordings stay in place on Mac, and large preprocessed WAVs stay in device-local `ProcessedCache/`.
   - Optionally choose **File → Export Source Audio for iPad…** to export deduplicated copies of the episode's raw recordings into a folder for AirDrop / Files transfer.

2. **On iPad**:
   - Open **Projects** (`☰`) and tap the synced episode (`☁ iCloud`). Waveforms and synced transcripts appear immediately.
   - Tap **Copy source audio to iPad…** and pick the transferred audio files (or folder) from Files.
   - The iPad app copies them into its private device-local vault (`Application Support/TwoOfCoinsStudio/LocalMedia/<syncId>/`, marked `isExcludedFromBackup = true` so iCloud Device Backup never uploads them either) and deduplicates split-stereo L/R tracks to a single file copy.
   - Edit freely on iPad (playback, mute/unmute, stars, cuts, review, volumes). Every save coordinates through `NSFileCoordinator`, increments `cloudSync.revision`, and **preserves the Mac's original canonical `path` and `relativePath`** in the manifest so Mac never loses its source links.
   - When finished with an episode, open **iCloud Sync & Local Audio** on iPad and tap **Remove local copies** to reclaim iPad storage without affecting iCloud edits or Mac originals.

3. **Live Sync & Conflict Handling**:
   - Both Mac and iPad monitor the open iCloud project with `NSFilePresenter`.
   - When newer edits arrive from another device while idle and clean, the project reloads smoothly while preserving playhead and scroll position; if playing or dirty, a non-intrusive **Load latest** banner appears.
   - Offline simultaneous edits are detected via `NSFileVersion` and surfaced with **Keep this version**, **Load other device's version**, or **Keep both (save copy)**.

## Building & Running the iPad App

```bash
# Build for iPad Simulator (default: iPad Pro 11-inch M5)
./scripts/build-ipad.sh --simulator

# Build for a physical iPad (uses Automatic Signing with your Apple Development team)
./scripts/build-ipad.sh --device --team 432Q8M52L8

# Build and install directly onto a paired physical iPad
xcrun devicectl list devices
./scripts/build-ipad.sh --install <IPAD_UDID>
```

You can also open `TwoOfCoinsStudio.xcodeproj` directly in Xcode, select the `TwoOfCoinsStudioiPad` scheme, and run on any iPad Simulator or connected iPad.

> **Tip for Mac + iPad iCloud folder alignment**: When the iPad app is signed with the `iCloud.com.twoofcoins.studio` capability and launched once, macOS automatically syncs `~/Library/Mobile Documents/iCloud~com~twoofcoins~studio/Documents` (visible in Finder as **iCloud Drive → Two Of Coins Studio**), which the Mac app picks up automatically. You can also link any shared iCloud Drive folder on either device via **Link iCloud folder…**.
