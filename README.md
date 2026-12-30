English | [简体中文](README.zh-CN.md)

# Two Of Coins Studio · 两块钱编辑室

A local podcast editor for **macOS and iPadOS** to transcribe, clean, and edit single- and dual/multi-track episodes offline — with lightweight Mac ↔ iPad iCloud edit sync.

## What's New in v4.0.0

- **Dual-track local recording support**: Split a single stereo recording into aligned Left/Right speaker tracks, suppress mic bleed, transcribe active non-cut intervals, **merge** contiguous segments on a track, and **reversibly collapse** multiple tracks into one unified audio + combined-waveform + multi-line transcript track (right-click to expand back anytime while preserving all edits).
- **Dedicated iPad editor & Mac ↔ iPad iCloud sync**: Edit anywhere on iPadOS with touch-first timeline ergonomics (pan, hold-then-drag multi-track box select, pinch zoom, one-tap mute/unmute, and Cut Review). Lightweight edits, mutes, transcripts, and waveforms sync automatically over iCloud while large raw recordings stay local on each device (see [docs/IPAD-SYNC.md](docs/IPAD-SYNC.md)).

![Two Of Coins Studio demo: multi-speaker sync and filler-word removal](docs/demo-en.gif)

## Install

Requires Apple silicon and macOS 14+.

### Homebrew (recommended)

```bash
brew tap chenruidong/tap
brew trust chenruidong/tap
brew install --cask chenruidong/tap/two-of-coins-studio
```

### Direct download

Download the `.dmg` from the [latest release](https://github.com/chenruidong/two-of-coins-studio/releases/latest), open it, and drag **Two Of Coins Studio** to **Applications**.

### First launch

Open the app, click **Model** in the right sidebar, and download a speech model. After download, everything runs offline.

## How to edit a podcast

### 1. Import audio
- **Single track**: click **Import audio** (WAV, MP3, M4A, AIFF, or FLAC).
- **Multi-speaker**: click **Multi-speaker sync** to add each speaker's track (plus an optional combined Zoom recording for alignment, and optional music tracks). Sync by a shared clap or the Zoom track.
- **Add / replace tracks**: click **＋ Add track** to add a new voice track (synced automatically via Zoom while keeping other tracks' edits intact) or an unlocked music track at any placement time. Click a track's delete button to remove it with confirmation.
- **Music**: click **Import music** anytime to add intro, outro, or background tracks. Right-click any unused resource in the library to delete it.

### 2. Clean up audio (optional)
- Use **Edit → Audio Preprocessing…** to reduce background noise and balance speaking volume across tracks, and toggle **Processed** anytime to compare with the original audio.
- For single-track postprocessing, use **Remove silence** in the left sidebar with editable threshold (dB) and remaining gap (s). In multi-track view, use **Remove silence in place** (below **Collapse dead air**) to run the same silence detection across all individual speaker tracks and cut silences in place without moving clips in time.

### 3. Edit by text
- Click **Transcribe audio** to generate a word-linked transcript.
- Click, shift-click, or drag across words and press **Delete** to remove them from the audio.
- Use **Search** or **Filler words** to find repeated phrases or fillers. Right-click any word to **Lock** it so bulk removal skips it.
- Click **Review matches** (or **Review selected audio**) to listen to **Original** vs. **Edited** and **Approve** or **Restore** each cut individually.

### 4. Edit on the timeline
- **Cut**: drag across a waveform and press **Delete**. Double-click anywhere in the editor to move the playhead without changing selection. In multi-speaker mode, speaker tracks stay sync-locked so cuts don't push speakers out of sync; use **Collapse dead air** in the left sidebar to close all-silent edit gaps.
- **Arrange**: select a segment and drag its top-center bar to slide it in time (even on sync-locked tracks), press **X** to split the selected track at the playhead, or press **Z** to delete a selected segment. Toggle **Cursor snap** and **Segment magnet** in the lower-left footer to snap dragged playheads or segment edges to nearby boundaries across all tracks. Right-click any segment to **Mute / Unmute** (temporary playback mute), **Copy / Paste**, or **Star / Un-star** (red salience highlight). Use **W / S** to switch tracks, **A / D** to nudge the playhead, **Q / E** (or the speed slider) to adjust playback speed in 0.1× steps, **L** / **T** to hide or show the left library and right transcript panels for a full editing workspace, and the **zoom bar** to drag the timescale slider (showing the live visible window in seconds — click the readout to save it to the left zoom button, e.g. `5 sec`, and click that button anytime to jump right back) or **Fit** the whole episode. Music tracks always move freely.
- **Mix**: select a segment to set volume or drag its yellow handles to fade in/out. Use each track's **M** (mute), **🎧** (playback-only monitor solo), volume control, and **◫** (local volume) to adjust levels.

### 5. Export
- Use **File → Export Audio…** (`⌘E`) to save a **WAV** or **M4A** episode.
- Click **Export subtitles** at the bottom of the transcript panel for **TXT** (default), **SRT**, or **VTT**.
- Open **Help → Show Cheatsheet** (`⇧⌘/`) anytime for all keyboard shortcuts, and switch between English and Chinese from the **Window** menu.
- Original recordings are never modified; keep them in place so projects can reopen cleanly. Projects auto-save in `~/two-of-coins-studio/projects/`.

## Shortcuts

| Action | Shortcut |
| --- | --- |
| Play / pause | `Space` |
| Playback speed slower / faster (±0.1×) | `Q` / `E` |
| Hide / show transcript panel | `T` |
| Hide / show resource library | `L` |
| Show shortcuts cheatsheet | `⇧⌘/` |
| Delete selection | `Delete` |
| Delete selected segment | `Z` |
| Split selected track at playhead | `X` |
| Switch selected track up / down | `W` / `S` |
| Move playhead left / right (×5 with Shift) | `A` / `D` |
| Undo / redo | `⌘Z` / `⇧⌘Z` |
| Copy / paste segment | `⌘C` / `⌘V` |
| New / import / open / save / save as / export | `⌘N` / `⌘I` / `⌘O` / `⌘S` / `⇧⌘S` / `⌘E` |
| Cut review: prev / next · original / edited · approve / restore | `[` / `]` · `O` / `E` · `A` / `R` |

## License & Brand Notice

The source code in this repository is licensed under the [Apache License, Version 2.0](LICENSE) (see also [NOTICE](NOTICE)).

**Name and logo rights are not released.** Pursuant to Section 6 of the Apache License 2.0, all rights to the names **"Two Of Coins Studio"**, **"Two of Coins Podcast"**, **"两块钱编辑室"**, and **"两块钱播客"**, as well as all logos, app icons, and brand artwork (`packaging/AppIconSource.jpg`, `Resources/web/app-icon.jpg`, `packaging/iPad/Assets.xcassets/AppIcon.appiconset/`), are strictly reserved and excluded from the open-source license. Forks and redistributions must use a different name and replace all logos and app icons.
