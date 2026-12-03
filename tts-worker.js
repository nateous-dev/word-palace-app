// Module worker: Kokoro TTS (kokoro-js 1.2.1, q8, wasm).
let ready = null;

function load() {
  ready ||= import('https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm').then(({ KokoroTTS }) =>
    KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: p => {
        if (p.status === 'progress' && /\.onnx$/.test(p.file)) postMessage({ type: 'download', percent: Math.round(p.progress) });
      }
    }));
  return ready;
}

onmessage = async ({ data: { id, text, voice } }) => {
  let tts;
  try {
    tts = await load();
  } catch (e) {
    postMessage({ type: 'fatal', error: String(e) });
    return;
  }
  try {
    const audio = await tts.generate(text, { voice });
    postMessage({ type: 'done', id, blob: audio.toBlob() });
  } catch (e) {
    postMessage({ type: 'error', id, error: String(e) });
  }
};
