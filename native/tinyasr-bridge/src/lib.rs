use std::ffi::{CStr, CString, c_char, c_void};
use std::fs;
use std::path::Path;
use std::slice;

use tinyasr::{Models, Transcription, Vad, VadState};

pub struct TinyASRVadHandle {
    vad: Vad,
}

pub struct TinyASRVadStateHandle {
    state: VadState,
}

pub struct TinyASRModelsHandle {
    models: Models,
}

pub struct TinyASRLidHandle {
    lid: tinyasr::lid::Model,
}

pub type BridgeTask = unsafe extern "C" fn(ctx: *mut c_void, i: usize);
pub type BridgeParallelFor = unsafe extern "C" fn(user: *mut c_void, count: usize, task: BridgeTask, ctx: *mut c_void);

struct SendUser(*mut c_void);
unsafe impl Send for SendUser {}
unsafe impl Sync for SendUser {}
impl SendUser {
    fn get(&self) -> *mut c_void {
        self.0
    }
}

unsafe fn put_err(msg: &str, err: *mut c_char, err_len: usize) {
    if err.is_null() || err_len == 0 {
        return;
    }
    let mut n = msg.len().min(err_len - 1);
    while n > 0 && !msg.is_char_boundary(n) {
        n -= 1;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(msg.as_ptr(), err as *mut u8, n);
        *err.add(n) = 0;
    }
}

unsafe fn cstr_to_str<'a>(p: *const c_char) -> Option<&'a str> {
    if p.is_null() {
        return None;
    }
    unsafe { CStr::from_ptr(p) }.to_str().ok()
}

fn push_json_escaped(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[unsafe(no_mangle)]
pub extern "C" fn tinyasr_bridge_version() -> u32 {
    tinyasr::version()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_string_free(s: *mut c_char) {
    if !s.is_null() {
        drop(unsafe { CString::from_raw(s) });
    }
}

// ---- Silero VAD ----

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_load_file(
    onnx_path: *const c_char,
    err: *mut c_char,
    err_len: usize,
) -> *mut TinyASRVadHandle {
    let Some(path) = (unsafe { cstr_to_str(onnx_path) }) else {
        unsafe { put_err("Invalid Silero VAD model path.", err, err_len) };
        return std::ptr::null_mut();
    };
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) => {
            unsafe { put_err(&format!("Could not read Silero VAD model: {e}"), err, err_len) };
            return std::ptr::null_mut();
        }
    };
    match Vad::from_onnx(&bytes) {
        Ok(vad) => Box::into_raw(Box::new(TinyASRVadHandle { vad })),
        Err(e) => {
            unsafe { put_err(e, err, err_len) };
            std::ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_free(vad: *mut TinyASRVadHandle) {
    if !vad.is_null() {
        drop(unsafe { Box::from_raw(vad) });
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn tinyasr_vad_state_new() -> *mut TinyASRVadStateHandle {
    Box::into_raw(Box::new(TinyASRVadStateHandle { state: VadState::new() }))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_state_reset(state: *mut TinyASRVadStateHandle) {
    if let Some(st) = unsafe { state.as_mut() } {
        st.state = VadState::new();
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_state_free(state: *mut TinyASRVadStateHandle) {
    if !state.is_null() {
        drop(unsafe { Box::from_raw(state) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_vad_eval_chunks(
    vad: *const TinyASRVadHandle,
    state: *mut TinyASRVadStateHandle,
    pcm: *const f32,
    num_chunks: usize,
    probs_out: *mut f32,
) -> i32 {
    let Some(vad) = (unsafe { vad.as_ref() }) else { return -1 };
    let Some(state) = (unsafe { state.as_mut() }) else { return -1 };
    if num_chunks == 0 {
        return 0;
    }
    if pcm.is_null() || probs_out.is_null() {
        return -1;
    }
    let Some(total_samples) = num_chunks.checked_mul(512) else { return -1 };
    let audio = unsafe { slice::from_raw_parts(pcm, total_samples) };
    let out = unsafe { slice::from_raw_parts_mut(probs_out, num_chunks) };
    for i in 0..num_chunks {
        let chunk = &audio[i * 512..(i + 1) * 512];
        out[i] = vad.vad.chunk(&mut state.state, chunk);
    }
    0
}

// ---- TinyASR Models & Chunk Transcription ----

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_models_load_file(
    asr_path: *const c_char,
    vad_path: *const c_char,
    err: *mut c_char,
    err_len: usize,
) -> *mut TinyASRModelsHandle {
    let Some(asr) = (unsafe { cstr_to_str(asr_path) }) else {
        unsafe { put_err("Invalid TinyASR model path.", err, err_len) };
        return std::ptr::null_mut();
    };
    let Some(vad) = (unsafe { cstr_to_str(vad_path) }) else {
        unsafe { put_err("Invalid Silero VAD model path.", err, err_len) };
        return std::ptr::null_mut();
    };
    match Models::load_file(Path::new(asr), Path::new(vad)) {
        Ok(models) => Box::into_raw(Box::new(TinyASRModelsHandle { models })),
        Err(e) => {
            unsafe { put_err(e, err, err_len) };
            std::ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_models_free(models: *mut TinyASRModelsHandle) {
    if !models.is_null() {
        drop(unsafe { Box::from_raw(models) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_models_set_threads(models: *mut TinyASRModelsHandle, threads: u32) {
    if let Some(m) = unsafe { models.as_mut() } {
        m.models.set_threads(threads as usize);
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_models_set_parallel_for(
    models: *mut TinyASRModelsHandle,
    parallel_for: Option<BridgeParallelFor>,
    user: *mut c_void,
    threads: u32,
) {
    let Some(m) = (unsafe { models.as_mut() }) else { return };
    let Some(f) = parallel_for else {
        m.models.set_threads(1);
        return;
    };
    let u = SendUser(user);
    m.models.set_parallel_for(threads.max(1) as usize, move |n, task: &(dyn Fn(usize) + Sync)| {
        unsafe extern "C" fn tramp(ctx: *mut c_void, i: usize) {
            let task = unsafe { &*(ctx as *const &(dyn Fn(usize) + Sync)) };
            task(i);
        }
        let ctx = &task as *const &(dyn Fn(usize) + Sync) as *mut c_void;
        unsafe { f(u.get(), n, tramp, ctx) };
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_transcribe_pcm(
    models: *const TinyASRModelsHandle,
    lang: *const c_char,
    beam: u32,
    pcm: *const f32,
    n_samples: usize,
    err: *mut c_char,
    err_len: usize,
) -> *mut c_char {
    let Some(m) = (unsafe { models.as_ref() }) else {
        unsafe { put_err("TinyASR model handle is null.", err, err_len) };
        return std::ptr::null_mut();
    };
    let Some(lang_str) = (unsafe { cstr_to_str(lang) }) else {
        unsafe { put_err("Invalid language code.", err, err_len) };
        return std::ptr::null_mut();
    };
    let audio = if pcm.is_null() || n_samples == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(pcm, n_samples) }
    };
    let b = if beam == 0 { tinyasr::DEFAULT_BEAM } else { beam as usize };
    let mut tr = match Transcription::new(&m.models, lang_str, b) {
        Ok(t) => t,
        Err(e) => {
            unsafe { put_err(&e, err, err_len) };
            return std::ptr::null_mut();
        }
    };
    let mut words = Vec::new();
    for chunk in audio.chunks(16_000 * 10) {
        tr.push(chunk);
        while let Some(ws) = tr.next() {
            words.extend(ws);
        }
    }
    tr.finish();
    while let Some(ws) = tr.next() {
        words.extend(ws);
    }

    let mut json = String::with_capacity(words.len() * 44 + 4);
    json.push('[');
    for (idx, w) in words.iter().enumerate() {
        if idx > 0 {
            json.push(',');
        }
        use std::fmt::Write;
        json.push_str("{\"text\":");
        push_json_escaped(&mut json, &w.text);
        let _ = write!(json, ",\"start\":{:.3},\"end\":{:.3},\"join\":{}}}", w.start, w.end, if w.join { "true" } else { "false" });
    }
    json.push(']');

    match CString::new(json) {
        Ok(cs) => cs.into_raw(),
        Err(_) => {
            unsafe { put_err("Failed to encode transcription JSON.", err, err_len) };
            std::ptr::null_mut()
        }
    }
}

// ---- TinyLID ----

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_lid_load_file(
    lid_path: *const c_char,
    vad_path: *const c_char,
    err: *mut c_char,
    err_len: usize,
) -> *mut TinyASRLidHandle {
    let Some(lp) = (unsafe { cstr_to_str(lid_path) }) else {
        unsafe { put_err("Invalid TinyLID model path.", err, err_len) };
        return std::ptr::null_mut();
    };
    let lid_bytes = match fs::read(lp) {
        Ok(b) => b,
        Err(e) => {
            unsafe { put_err(&format!("Could not read TinyLID model: {e}"), err, err_len) };
            return std::ptr::null_mut();
        }
    };
    let mut lid = match tinyasr::lid::Model::from_bytes(&lid_bytes) {
        Ok(m) => m,
        Err(e) => {
            unsafe { put_err(e, err, err_len) };
            return std::ptr::null_mut();
        }
    };
    if let Some(vp) = unsafe { cstr_to_str(vad_path) } {
        if !vp.is_empty() {
            match fs::read(vp) {
                Ok(vb) => {
                    if let Err(e) = lid.set_vad(&vb) {
                        unsafe { put_err(e, err, err_len) };
                        return std::ptr::null_mut();
                    }
                }
                Err(e) => {
                    unsafe { put_err(&format!("Could not read Silero VAD model for TinyLID: {e}"), err, err_len) };
                    return std::ptr::null_mut();
                }
            }
        }
    }
    Box::into_raw(Box::new(TinyASRLidHandle { lid }))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_lid_free(lid: *mut TinyASRLidHandle) {
    if !lid.is_null() {
        drop(unsafe { Box::from_raw(lid) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_lid_set_parallel_for(
    lid: *mut TinyASRLidHandle,
    parallel_for: Option<BridgeParallelFor>,
    user: *mut c_void,
    threads: u32,
) {
    let Some(h) = (unsafe { lid.as_mut() }) else { return };
    let Some(f) = parallel_for else {
        h.lid.set_threads(1);
        return;
    };
    let u = SendUser(user);
    h.lid.set_parallel_for(threads.max(1) as usize, move |n, task: &(dyn Fn(usize) + Sync)| {
        unsafe extern "C" fn tramp(ctx: *mut c_void, i: usize) {
            let task = unsafe { &*(ctx as *const &(dyn Fn(usize) + Sync)) };
            task(i);
        }
        let ctx = &task as *const &(dyn Fn(usize) + Sync) as *mut c_void;
        unsafe { f(u.get(), n, tramp, ctx) };
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn tinyasr_bridge_lid_detect(
    lid: *const TinyASRLidHandle,
    pcm: *const f32,
    n_samples: usize,
    candidates: *const c_char,
    lang_out: *mut c_char,
    lang_len: usize,
    p_out: *mut f32,
) -> i32 {
    if lang_out.is_null() || lang_len == 0 {
        return -1;
    }
    unsafe { *lang_out = 0 };
    let Some(h) = (unsafe { lid.as_ref() }) else { return -1 };
    if pcm.is_null() || n_samples == 0 {
        return 0;
    }
    let audio = unsafe { slice::from_raw_parts(pcm, n_samples) };
    let list_str = unsafe { cstr_to_str(candidates) }.unwrap_or("");
    let cands: Vec<&str> = list_str.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    let Some((lang, prob)) = h.lid.detect(audio, &cands) else {
        return 0;
    };
    if lang.len() >= lang_len {
        return -1;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(lang.as_ptr(), lang_out as *mut u8, lang.len());
        *lang_out.add(lang.len()) = 0;
        if !p_out.is_null() {
            *p_out = prob;
        }
    }
    1
}
