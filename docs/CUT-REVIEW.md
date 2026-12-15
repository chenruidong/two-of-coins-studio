# Per-cut review

Review starts from the current arrangement, including earlier manual edits. It preserves that arrangement and the original source recordings. Each proposed cut can be auditioned, approved, restored, or reapplied independently. A saved `.podcaststudio` project retains these decisions; reopening does not depend on the temporary Undo stack.

## Workflow

1. Select a waveform range or words and choose **Review selection**. For a batch, use transcript search or filler labels and **Review matches**. Transcript-based review and word deletion first check the original source audio. Candidates that fall mostly in quiet audio or begin more than 120 ms before audible activity stay audible and receive a boundary-review notice. Select a deliberate waveform range to review them manually. A proposal is a candidate, not a claim that a word is expendable or its transcript timing is correct.
2. Open **Cut review** and select a cut. The original-source waveform marks the proposed removed span. Source seconds stay fixed while the edited timeline changes.
3. **Play original** restores only this cut for comparison; all other review decisions remain in force. **Play edited** removes this cut, including when its saved status is Restored. Previews include surrounding context and the project mix, then stop. The main timeline playhead stays separate from comparison playback.
4. **Approve** keeps the removal. **Restore** keeps its audio. Reapplying a restored cut makes it pending again. For a single-span cut, edit source start/end to refine the boundary; changing an approved boundary requires review again. Overlapping cut records are rejected to keep independent restoration unambiguous.
5. Save at any time. Resolve all pending cuts before exporting. Export uses the resulting timeline without altering source files or ending review.

Review always closes removed time on the affected track. Other tracks retain their placement, following the editor's existing ripple convention. Pending cuts are active in the preview and clearly marked until approved or restored. Selecting a range while review is active adds another candidate in current timeline coordinates; the model converts it back to the starting clip occurrence and source times.

Segment movement, splitting, effects, inserting silence, copying audio into the arrangement, and importing/adding recordings are disabled during active review. These operations could otherwise invalidate independent restoration. **Restore all and end review** restores the starting arrangement and reenables these tools; this operation is also undoable. Saving/exporting retains individual restoration. This version does not combine arbitrary rearrangement with an active cut ledger.

## Project data and local agent use

Version-1 projects without `review` still open normally. The optional `review` object contains:

- `version: 1` and `baselineClips`: the immutable arrangement at review start.
- `cuts`: stable IDs, labels, reasons, `pending`/`approved`/`restored` status, and source intervals scoped to a baseline clip occurrence.
- `project.clips`: the current rendered arrangement derived from the baseline and active cuts, with deterministic IDs and baseline correspondence.

Source anchoring distinguishes separate uses of the same recording. Rebuilding from all active cuts prevents an earlier restoration from shifting a later cut onto the wrong word. Project validation rejects invalid ranges, overlaps, duplicate identities, unsupported states, and a timeline inconsistent with its ledger.

Use `Resources/web/review.js` from Node for agent-produced review projects. Its exported `create(project, proposals)` starts review, and `add(project, proposals)` adds current-timeline proposals. A proposal has `label`, `reason`, and `ranges: [{start, end, track, clipId?}]`. Scope text candidates with `clipId`; a waveform track selection can span clip occurrences. `create` and `add` return a new project rather than modifying their input. Validate with `StudioCore.validate`, then write a separate `.podcaststudio` file and open it in the app. Existing media paths must remain valid. No new transcription or filler classification is run by this model.

The other pure APIs are `setStatus`, `updateBounds` (source seconds), `clear`, `preview`, `cutInfo`, `baselineTime`, `rebuild`, and `validate`. `preview` returns cropped, rebased clips for the same native renderer used by timeline playback/export. Native playback IDs and generation checks prevent delayed playback events from an earlier comparison from controlling a newer one.

## Checks

`node --test tests/*.test.cjs` exercises source mapping, independently restored cuts, persisted/undo state, preview scope, malformed records, UI arrangement guards, export approval, and playback replacement. The native `--self-test` covers actual audio rendering and playback identity. The review demonstration derived from user-selected ranges is a rounded reconstruction; transcription labels and waveform minima alone do not certify word boundaries or natural joins.

## Cut timing safeguard

Whisper token timestamps remain approximate. Transcript-based operations check source audio before using those timestamps to make cuts.

Before Review matches, Review selected words, or Delete selected words can affect audio, the native code reads bounded source PCM windows (1.5 seconds of surrounding context) into 10 ms RMS bins. It uses the strongest channel to preserve right-only or opposite-phase stereo activity. The UI maps each clip occurrence back to original source seconds before checking, including earlier ripple cuts and repeated uses of one source. A relative local activity threshold with an absolute floor rejects predominantly quiet intervals and long quiet leads. Missing audio or malformed evidence prevents the operation; an asynchronous reply cannot modify a replaced project. Waveform-selected ranges remain deliberate manual edits.

This conservative veto does not locate a word phonetically, certify the entire filler was removed, or shift an uncertain word onto the next sound. Nearby activity alone is insufficient to establish word identity. Original/Edited listening and boundary review are still required. Saved review decisions are preserved as recorded: restore old incorrect proposals and recreate them using the updated method or choose their boundaries manually.

Regression checks cover quiet intervals with a speech tail, long quiet leads, source offsets after ripple and duplication, mixed accepted/rejected batches, text-selection deletion, missing source audio and stale native replies.
