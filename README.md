English | [简体中文](README.zh-CN.md)

# Two Of Coins Studio · 两块钱编辑室

A macOS podcast editor for transcribing and editing single- and multi-speaker episodes locally.

![Two Of Coins Studio demo: multi-speaker sync and filler-word removal](docs/demo-en.gif)

## Install

Requires Apple silicon and macOS 14+.

### Homebrew (recommended)

```bash
brew tap chenruidong/tap
brew trust chenruidong/tap
brew install --cask chenruidong/tap/two-of-coins-studio
```

> Note: This is a personal project, so Apple notarization is not yet performed; the Homebrew cask clears `com.apple.quarantine` in `postflight_steps` after install and upgrade.

### Direct download

1. Download the `.dmg` from the [latest release](https://github.com/chenruidong/two-of-coins-studio/releases/latest), open it, and drag **Two Of Coins Studio** to **Applications**.
2. Since the app is not yet Apple-notarized, if macOS blocks the first launch, allow it in **System Settings → Privacy & Security**.

### First launch

Open the app, click **Model** in the right sidebar, and download a speech model. After download, everything runs offline.

## How to edit a podcast

### 1. Import audio
- **Single track**: click **Import audio** (WAV, MP3, M4A, AIFF, or FLAC).
- **Multi-speaker**: click **Multi-speaker sync** to add each speaker's track (plus an optional combined Zoom recording for alignment, and optional music tracks). Sync by a shared clap or the Zoom track.
- **Add / replace tracks**: click **＋ Add track** to add a new voice track (synced automatically via Zoom while keeping other tracks' edits intact) or an unlocked music track at any placement time. Click a track's delete button to remove it with confirmation.
- **Music**: click **Import music** anytime to add intro, outro, or background tracks.

### 2. Clean up audio (optional)
- Click **Preprocess** to reduce background noise and balance speaking volume across tracks.
- Click **Processed** on the toolbar anytime to compare with the original audio.

### 3. Edit by text
- Click **Transcribe audio** to generate a word-linked transcript.
- Click, shift-click, or drag across words and press **Delete** to remove them from the audio.
- Use **Search** or **Filler words** to find repeated phrases or fillers. Right-click any word to **Lock** it so bulk removal skips it.
- Click **Review matches** (or **Review selected audio**) to listen to **Original** vs. **Edited** and **Approve** or **Restore** each cut individually.

### 4. Edit on the timeline
- **Cut**: drag across a waveform and press **Delete**. In multi-speaker mode, speaker tracks stay sync-locked so cuts don't push speakers out of sync.
- **Arrange**: drag a segment's title to move it, press **X** to split the selected track at the playhead, or press **Z** to delete a selected segment. Use **W / S** to switch tracks and **A / D** to nudge the playhead. Music tracks always move freely.
- **Mix**: select a segment to set volume or drag its yellow handles to fade in/out. Use each track's **M** (mute), **🎧** (playback-only monitor solo), volume control, and **◫** (local volume) to adjust levels.

### 5. Export
- Use **File → Export Audio…** (`⌘E`) to save a **WAV** or **M4A** episode.
- Click **Export subtitles** at the bottom of the transcript panel for **SRT** or **VTT**.
- Switch between English and Chinese anytime from the **Window** menu.
- Original recordings are never modified; keep them in place so projects can reopen cleanly. Projects auto-save in `~/two-of-coins-studio/projects/`.

## Shortcuts

| Action | Shortcut |
| --- | --- |
| Play / pause | `Space` |
| Delete selection | `Delete` |
| Delete selected segment | `Z` |
| Split selected track at playhead | `X` |
| Switch selected track up / down | `W` / `S` |
| Move playhead left / right (×5 with Shift) | `A` / `D` |
| Undo / redo | `⌘Z` / `⇧⌘Z` |
| Copy / paste segment | `⌘C` / `⌘V` |
| New / import / open / save / save as / export | `⌘N` / `⌘I` / `⌘O` / `⌘S` / `⇧⌘S` / `⌘E` |
| Cut review: prev / next · original / edited · approve / restore | `[` / `]` · `O` / `E` · `A` / `R` |
