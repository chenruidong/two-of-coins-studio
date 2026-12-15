# Local bilingual transcription

Two Of Coins Studio bundles [whisper.cpp v1.9.5](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.5) and defaults to the multilingual [Whisper large-v3-turbo model](https://huggingface.co/openai/whisper-large-v3-turbo). Audio is decoded and transcribed on the Mac. No audio, transcript, or project is uploaded. The first-use **Download & use** action fetches a public model from Hugging Face; later transcription works offline.

## Model installation

The **Model** button below **Transcribe audio** opens a picker at any time, including before importing audio. The catalog contains six multilingual full-precision GGML models:

| Model | Download bytes | Approximate size |
| --- | ---: | ---: |
| Tiny | 77,691,713 | 78 MB |
| Base | 147,951,465 | 148 MB |
| Small | 487,601,967 | 488 MB |
| Medium | 1,533,763,059 | 1.53 GB |
| Large v3 Turbo (default) | 1,624,555,275 | 1.62 GB |
| Large v3 | 3,095,033,483 | 3.10 GB |

Use **Download & use** to install a model, or **Use model** to switch to an installed model without network access. Selection applies to future transcriptions; existing transcripts and edits stay unchanged. Each transcription captures its model when it starts and stores that ID with the source's transcript. Selection is blocked while a download or transcription is running.

Files live at `~/Library/Application Support/Podcast Studio/models/ggml-<model>.bin`, with separate `<model>.verified.json` receipts and a `selected-model.json` preference. They are outside the app bundle and contain no app-version dependency. Updating or replacing the app keeps every download and the selection. Switching models never removes another model. The original `ggml-large-v3-turbo.bin` and `large-v3-turbo.verified.json` layout is reused unchanged; without a preference file, Turbo remains the default.

Exact sizes and SHA-256 values are pinned in `Sources/TwoOfCoinsStudio/TranscriptionModels.swift`, using [official whisper.cpp model metadata](https://huggingface.co/ggerganov/whisper.cpp/tree/5359861c739e955e79d9a303bcbc70fb988958b1), verified October 11, 2026. Download URLs pin that immutable revision. App upgrades do not check for or silently replace upstream weights.

Download progress and cancellation are available in the editor. A complete HTTP response, exact file size, and SHA-256 are checked before an operation-specific `.partial` file is promoted. Failed/cancelled downloads preserve other models and the previous selection. The verification receipt records the digest and file modification time; missing, replaced, or modified files require reinstallation. The picker changes the selection only after successful installation.

The DMG contains the engine and editor, not model weights. Smaller models may omit more words; these choices are not a quality benchmark. Listen before cutting using any model's token timing.

## Transcription and edit timing

AVFoundation streams the imported audio into a temporary 16 kHz mono PCM WAV. The bundled CLI uses automatic language detection, transcription rather than translation, one processor, and full JSON token timing. A bilingual context prompt encourages preservation of English, Chinese, and spoken fillers. English subword tokens are combined; CJK tokens retain their original time spans. Sentence groups use punctuation, speech gaps, and a maximum display duration. The editor regroups sentences after timeline edits.

Word cut points derive from Whisper token offsets, clamped to monotonic source-audio boundaries. No equal-duration interpolation creates pretend word timings. Untimed punctuation attaches to its previous word; zero-length lexical tokens are grouped with a timed neighbor. Unusable lexical timing fails instead of making arbitrary cuts. Chinese timed units can contain a character or several characters; selecting part of one such unit selects its audio interval.

Filler labels identify transcript candidates. Speech recognition can miss short fillers, mistake names, or insert words; a fluent word such as “like” or “其实” is not always a filler. The editor lets you listen and select the candidates before bulk deletion, and Undo restores the edit. Original audio files remain unchanged.

## Build and verification

`scripts/build-whisper.sh` verifies a pinned source archive and builds an arm64 helper with static Whisper/GGML libraries and embedded Metal sources. It needs CMake and Apple command-line tools. Runtime dependencies are only macOS frameworks/system libraries; Homebrew is not needed to run the app. The helper targets macOS 14 or newer and is bundled at `Contents/Resources/bin/whisper-cli`.

```sh
scripts/build-whisper.sh
scripts/test-transcriber.sh
```

The tests cover bilingual text, English subword merging, punctuation, timing clamping, missing timing rejection, no-speech results, real 44.1 kHz stereo to 16 kHz mono conversion, and cancellation during conversion. An optional real JSON result and source duration can be passed to the test script.

On October 10, 2026, the built helper and SHA-verified large-v3-turbo model also completed two local inference smoke tests on Apple Metal:

- The upstream 11-second JFK recording produced the expected English statement and 22 monotonic word intervals.
- A locally synthesized 11.36-second Chinese/English fixture preserved the Chinese sentence, “podcast,” “audio editing,” “you know,” “嗯,” and “那个,” with 24 monotonic timed units.

These are integration smoke tests, not a quality benchmark on natural bilingual podcasts. Development fixtures and the test model are under ignored `.build/smoke/`; they are not shipped in the DMG.

Engine and model MIT license notices are included in `WHISPER-LICENSE.txt` and `WHISPER-MODEL-LICENSE.txt`.
