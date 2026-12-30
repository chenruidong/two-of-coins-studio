#ifndef TINYASR_BRIDGE_H
#define TINYASR_BRIDGE_H

#include <stddef.h>
#include <stdint.h>
#include <zlib.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct TinyASRVadHandle TinyASRVadHandle;
typedef struct TinyASRVadStateHandle TinyASRVadStateHandle;
typedef struct TinyASRModelsHandle TinyASRModelsHandle;
typedef struct TinyASRLidHandle TinyASRLidHandle;

typedef void (*tinyasr_bridge_task)(void *ctx, size_t i);
typedef void (*tinyasr_bridge_parallel_for)(void *user, size_t count, tinyasr_bridge_task task, void *ctx);

/* Version of the underlying tinyasr engine. */
uint32_t tinyasr_bridge_version(void);

/* Free a UTF-8 string returned by tinyasr_bridge_transcribe_pcm. */
void tinyasr_bridge_string_free(char *s);

/* ---- Silero VAD (512 samples = 32 ms per chunk at 16 kHz mono float32 in [-1, 1]) ---- */

TinyASRVadHandle *tinyasr_vad_load_file(const char *onnx_path, char *err, size_t err_len);
void tinyasr_vad_free(TinyASRVadHandle *vad);

TinyASRVadStateHandle *tinyasr_vad_state_new(void);
void tinyasr_vad_state_reset(TinyASRVadStateHandle *state);
void tinyasr_vad_state_free(TinyASRVadStateHandle *state);

/* Evaluate num_chunks contiguous 512-sample chunks (pcm length >= num_chunks * 512).
 * Writes num_chunks speech probabilities in [0, 1] into probs_out.
 * Returns 0 on success, -1 on invalid arguments. */
int32_t tinyasr_vad_eval_chunks(
    const TinyASRVadHandle *vad,
    TinyASRVadStateHandle *state,
    const float *pcm,
    size_t num_chunks,
    float *probs_out
);

/* ---- TinyASR Zipformer Draft Recognizer ---- */

TinyASRModelsHandle *tinyasr_bridge_models_load_file(
    const char *asr_path,
    const char *vad_path,
    char *err,
    size_t err_len
);
void tinyasr_bridge_models_free(TinyASRModelsHandle *models);

void tinyasr_bridge_models_set_threads(TinyASRModelsHandle *models, uint32_t threads);
void tinyasr_bridge_models_set_parallel_for(
    TinyASRModelsHandle *models,
    tinyasr_bridge_parallel_for parallel_for,
    void *user,
    uint32_t threads
);

/* Transcribe a single bounded 16 kHz mono float32 PCM buffer with the given language code
 * (e.g. "zh-Hans", "en") and beam width (0 -> default 4, 1 -> greedy).
 * Returns a newly allocated UTF-8 JSON array string:
 *   [{"text":"...","start":0.12,"end":0.36,"join":false}, ...]
 * Caller must free with tinyasr_bridge_string_free(). Returns NULL on error (reason in err). */
char *tinyasr_bridge_transcribe_pcm(
    const TinyASRModelsHandle *models,
    const char *lang,
    uint32_t beam,
    const float *pcm,
    size_t n_samples,
    char *err,
    size_t err_len
);

/* ---- TinyLID Spoken Language Identification ---- */

TinyASRLidHandle *tinyasr_bridge_lid_load_file(
    const char *lid_path,
    const char *vad_path,
    char *err,
    size_t err_len
);
void tinyasr_bridge_lid_free(TinyASRLidHandle *lid);

void tinyasr_bridge_lid_set_parallel_for(
    TinyASRLidHandle *lid,
    tinyasr_bridge_parallel_for parallel_for,
    void *user,
    uint32_t threads
);

/* Detect dominant language among comma-separated candidates (e.g. "zh,en") in 16 kHz mono PCM.
 * Returns 1 if detected (writes NUL-terminated code to lang_out and probability to p_out),
 * 0 if no speech detected, -1 on error. */
int32_t tinyasr_bridge_lid_detect(
    const TinyASRLidHandle *lid,
    const float *pcm,
    size_t n_samples,
    const char *candidates,
    char *lang_out,
    size_t lang_len,
    float *p_out
);

#ifdef __cplusplus
}
#endif

#endif /* TINYASR_BRIDGE_H */
