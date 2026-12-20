# STT spike: transcript without paste, in English and Taiwanese Mandarin

## Run

- Live run: decision written to config/defaults/stt.json.
- Commands were spawned with argv arrays: `superwhisper transcribe FILE` and `voxtype <model args> transcribe FILE` (never `--insert`, never `--help`), `superwhisper history list --limit 5`, `wl-paste -n` (hashed in memory, content never printed or stored), `pw-record`, `ffprobe`, `ffmpeg`.
- No dictation setting was changed; no assertion uses Superwhisper's phase or history total.
- Clipboard access: WAYLAND_DISPLAY=wayland-1, from the environment.

Measured on: hyprland=0.57.2, omarchy=4.6.0-2, sway=1.12, rex=1.0.1, voxtype=1.3.2, date=2026-12-19

## Samples

- Audio: downloaded as data into the new empty directory spikes/tmp/audio/.
- `jfk.wav` from https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/samples/jfk.wav; `jfk16.wav` is its 16 kHz mono signed 16-bit copy made by `ffmpeg`.
- `zh.wav` from https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/test_wavs/zh.wav; `zh16.wav` is its 16 kHz mono signed 16-bit copy made by `ffmpeg`.

| File | sha256 |
| --- | --- |
| jfk.wav | 59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e |
| jfk16.wav | a722a776746ca37c542a11a22c991668127a520daaa37231d9d5c5a110ca108a |
| zh.wav | b77f1794fe374a0ba1ee1dc458bfaf9349496cbbfc32780c50ba3c5a7ad8e373 |
| zh16.wav | 6f0d1a8505c7cbc0385ae07e9c627a695f5138f7a32301b6d24f5e54a3e1029c |

## Transcription

| Backend | File | Exit | Wall ms | Shape | Text field | Pass (printed output) | Clipboard hash after the run |
| --- | --- | --- | --- | --- | --- | --- | --- |
| superwhisper | jfk16.wav | not run | 0 | text | - | false | clipboard empty (cannot hold the transcript) |
| superwhisper | zh16.wav | not run | 0 | text | - | false | clipboard empty (cannot hold the transcript) |
| voxtype SenseVoiceSmall-Q8_0.gguf | jfk16.wav | 0 | 623 | text | - | true | clipboard empty (cannot hold the transcript) |
| voxtype SenseVoiceSmall-Q8_0.gguf | zh16.wav | 0 | 378 | text | - | false | clipboard empty (cannot hold the transcript) |
| voxtype Qwen3-ASR-0.6B-Q8_0.gguf | jfk16.wav | 0 | 1964 | text | - | true | clipboard empty (cannot hold the transcript) |
| voxtype Qwen3-ASR-0.6B-Q8_0.gguf | zh16.wav | 0 | 1133 | text | - | true | clipboard empty (cannot hold the transcript) |
| voxtype small | jfk16.wav | 0 | 5807 | text | - | true | clipboard empty (cannot hold the transcript) |
| voxtype small | zh16.wav | 0 | 5143 | text | - | true | clipboard empty (cannot hold the transcript) |

- `superwhisper` on `jfk16.wav`: printed transcript ""; contains `country`: false; stderr: "superwhisper: not found on PATH".
- `superwhisper` on `zh16.wav`: printed transcript ""; CJK characters: 0 (needs 6); Simplified-only characters 开时间点: none; contains 下午: false; stderr: "superwhisper: not found on PATH".
- `voxtype SenseVoiceSmall-Q8_0.gguf` on `jfk16.wav`: printed transcript "and so my fellow americans ask not what your country can do for you ask what you can do for your country"; contains `country`: true.
- `voxtype SenseVoiceSmall-Q8_0.gguf` on `zh16.wav`: printed transcript "开饭时间早上九点至下午五点"; CJK characters: 13 (needs 6); Simplified-only characters 开时间点: found; contains 下午: true.
- `voxtype Qwen3-ASR-0.6B-Q8_0.gguf` on `jfk16.wav`: printed transcript "And so, my fellow Americans, ask not what your country can do for you; ask what you can do for your country."; contains `country`: true.
- `voxtype Qwen3-ASR-0.6B-Q8_0.gguf` on `zh16.wav`: printed transcript "開放時間：早上九點至下午五點。"; CJK characters: 13 (needs 6); Simplified-only characters 开时间点: none; contains 下午: true.
- `voxtype small` on `jfk16.wav`: printed transcript "And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country."; contains `country`: true.
- `voxtype small` on `zh16.wav`: printed transcript "開放時間早上九點至下午五點。"; CJK characters: 13 (needs 6); Simplified-only characters 开时间点: none; contains 下午: true.

A plain-text answer is read as its last paragraph: `voxtype` prints progress lines, a blank line, then the transcript.
The paste check compares the clipboard sha256 with the sha256 of every transcript of that run (printed, or found in its History row; as returned, trimmed, and trimmed with a trailing newline). The hash is taken after the queued file's row has appeared, so a paste made on completion would be seen. Anything else on the clipboard cannot fail it; a clipboard that could not be read leaves the check unproven and fails the backend.

## Voxtype models

Each model is tried in this order with an empty config (`-c /dev/null`), so the owner's Voxtype config is neither read nor changed; the first that passes English, Taiwanese Mandarin and the paste check is voxtype's answer.

- `SenseVoiceSmall-Q8_0.gguf` (`voxtype -c /dev/null --engine gguf --gguf-model SenseVoiceSmall-Q8_0.gguf --gguf-architecture sensevoice transcribe FILE`): fails (Taiwanese Mandarin transcript failed).
- `Qwen3-ASR-0.6B-Q8_0.gguf` (`voxtype -c /dev/null --engine gguf --gguf-model Qwen3-ASR-0.6B-Q8_0.gguf --gguf-architecture qwen3_asr transcribe FILE`): passes - chosen.
- `small` (`voxtype -c /dev/null --engine whisper --model small --initial-prompt 以下是臺灣繁體中文或英文的句子。 transcribe FILE`): passes.

## Superwhisper history

- Rows whose text equals a printed transcript (`superwhisper history list --limit 5`): skipped (`superwhisper transcribe` printed no transcript to look for); 0 rows read, 0 matching.
- history_row=false; history_keeps_audio=false (true only when a spike row names an audio file that exists).
- A spike row whose delivery is set to anything but `none` fails the backend.

## Microphone

- `pw-record --rate 16000 --channels 1 --format s16 spikes/tmp/audio/mic.wav` ran for 1000 ms and was ended by SIGINT (exit 1).
- File written: true; `ffprobe` exit: 0; duration: 0.958313 s (needs 0.5 s); record_ok=true.
- `spikes/tmp/audio/mic.wav` deleted at once: true. The recording was never transcribed, copied or kept.

## Decision

Rule, as the plan writes it: the first of `superwhisper`, `voxtype` whose `transcribe` output passes English and Taiwanese Mandarin and whose run passes the paste check; a recording of at least 0.5 s is required as well. Voxtype stands for the first of its models above that passes.

- superwhisper: fails (English transcript failed; Taiwanese Mandarin transcript failed)
- voxtype: passes
- record_ok: true
- backend: voxtype; args: `-c /dev/null --engine gguf --gguf-model Qwen3-ASR-0.6B-Q8_0.gguf --gguf-architecture qwen3_asr`; `ms` in the decision file is the slower of a backend's two `transcribe` calls, `history_ms` the slower wait for a queued file's row.

VERDICT: PASS
