# Two Of Coins Studio · 两块钱编辑室

A macOS podcast editor for transcribing and editing single- and multi-speaker episodes locally.

## Install

Requires Apple silicon and macOS 14+.

### Homebrew (recommended)

```bash
brew tap chenruidong/tap
brew trust chenruidong/tap
brew install --cask chenruidong/tap/two-of-coins-studio
```

> Note: This is a personal project, so Apple notarization is not performed; the Homebrew cask clears `com.apple.quarantine` in `postflight_steps` after install and upgrade.

### Direct download

1. Download the `.dmg` from the [latest release](https://github.com/chenruidong/two-of-coins-studio/releases/latest), open it, and drag **Two Of Coins Studio** to **Applications**.
2. Since the app is not Apple-notarized, if macOS blocks the first launch, allow it in **System Settings → Privacy & Security**.

### First launch

Open the app, click **Model** in the right sidebar, and download a speech model (Large v3 Turbo is the default, ~1.6 GB; supports English and Chinese). After download, everything runs offline.

Click **中文 / English** in the top right to switch the interface language.

## How to edit a podcast

### 1. Import audio
- **Single track**: click **Import audio** (WAV, MP3, M4A, AIFF, or FLAC).
- **Multi-speaker**: click **Multi-speaker sync** to add each speaker's track (plus an optional combined Zoom recording for alignment, and optional music tracks). Sync by a shared clap or the Zoom track, or click **Magic Edit** to sync, trim pre-roll, and transcribe in one step.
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
- **Arrange**: drag a segment's title to move it, press **S** to split at the playhead, or press **G** (**Open gap**) to split all speakers and make room for music. Music tracks always move freely.
- **Mix**: select a segment to set volume or drag its yellow handles to fade in/out. Use each track's **M** (mute), **S** (solo), volume control, and **◫** (local volume) to adjust levels.

### 5. Export
- Click **Export audio** to save a **WAV** or **M4A** episode.
- Click **Export subtitles** at the bottom of the transcript panel for **SRT** or **VTT**.
- Original recordings are never modified; keep them in place so projects can reopen cleanly. Projects auto-save in `~/two-of-coins-studio/projects/`.

## Shortcuts

| Action | Shortcut |
| --- | --- |
| Play / pause | `Space` |
| Delete selection | `Delete` |
| Split at playhead | `S` |
| Split all speakers & open gap | `G` |
| Undo / redo | `⌘Z` / `⇧⌘Z` |
| Copy / paste segment | `⌘C` / `⌘V` |
| New / import / open / save / export | `⌘N` / `⌘I` / `⌘O` / `⌘S` / `⌘E` |
| Cut review: prev / next · original / edited · approve / restore | `[` / `]` · `O` / `E` · `A` / `R` |
