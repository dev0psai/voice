# voice

Push-to-talk dictation for terminal coding agents: [ta](https://github.com/dev0psai/ta) and pi load
it unchanged. ffmpeg records the microphone, whisper.cpp transcribes it on your machine: no cloud
API, works offline.

## Install

```bash
ta install git:github.com/dev0psai/voice      # ta
pi install git:github.com/dev0psai/voice      # pi
```

Needs `ffmpeg` and whisper.cpp (`whisper-cli`) on PATH, and a ggml model:

```bash
brew install ffmpeg whisper-cpp
mkdir -p ~/.cache/whisper
curl -L -o ~/.cache/whisper/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
```

Windows: `bin/dictate.cmd` with ffmpeg and `whisper-cli.exe` in `%USERPROFILE%\bin\whisper`; set
`VOICE_MIC` to your microphone's name (`bin\dictate.cmd doctor` lists them).

## Use

| | |
|---|---|
| `ctrl+shift+space` / `alt+shift+space` | start/stop recording; the transcript goes into the editor |
| `alt+ctrl+space` | start/stop recording; the transcript is sent at once |
| `/dictate [secs]` | record N seconds (default 8) into the editor |
| `/voice-doctor` | check microphone, whisper and model |

`bin/dictate.sh doctor` (or `dictate.cmd doctor`) checks the setup from a shell.

## Settings

| variable | what |
|---|---|
| `VOICE_MODEL` | ggml model path (default `~/.cache/whisper/ggml-large-v3-turbo-q5_0.bin`) |
| `VOICE_LANG` | spoken language, `auto` (default) or e.g. `en` |
| `VOICE_LANGS` | languages auto-detect may pick, e.g. `en,de` (others are re-run in the first) |
| `VOICE_MIC` / `VOICE_DEVICE` | microphone by name / by index |
| `VOICE_PROMPT` | vocabulary hint for whisper |
| `VOICE_BIN` | a recorder script of your own |

The older `PI_DICTATE_*` and `TA_DICTATE_*` names also work. A recorder installed in the agent's data
folder (`bin/dictate.sh`, or the older `pi-dictate.sh`) is used instead of the bundled one.

## License

MIT
