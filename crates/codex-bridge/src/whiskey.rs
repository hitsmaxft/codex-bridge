use codex_bridge::{BackendFailure, RealtimeAudioChunk};

use crate::WhiskeyRuntimeConfig;

pub(crate) fn is_ready(config: &WhiskeyRuntimeConfig) -> bool {
    crate::whisper::is_ready(config.listen)
}

pub(crate) fn transcribe(
    config: &WhiskeyRuntimeConfig,
    audio: &RealtimeAudioChunk,
) -> Result<String, BackendFailure> {
    crate::whisper::transcribe(config.listen, audio, "auto", None, false)
}
