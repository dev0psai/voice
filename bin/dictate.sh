#!/bin/bash
# dictate.sh - record from the mic, transcribe locally with whisper.cpp.
# Recorder of the voice package. Settings: VOICE_* (or the older PI_DICTATE_* / TA_DICTATE_*).
#
# Usage:
#   dictate.sh start        begin recording (backgrounds ffmpeg, returns)
#   dictate.sh stop         stop recording, print transcript on stdout
#   dictate.sh cancel       stop recording, discard audio
#   dictate.sh once [secs]  record for N seconds (default 8), print transcript
#
# Env:
#   PI_DICTATE_DEVICE  ffmpeg avfoundation audio index (0-4)
#   PI_DICTATE_MIC     preferred device NAME matched as a substring; takes
#                      precedence over PI_DICTATE_DEVICE. Indices shift when
#                      devices are replugged, names do not.
#   PI_DICTATE_MODEL   ggml model path
#   PI_DICTATE_PROMPT  vocabulary hint passed to whisper --prompt. Steers
#                      recognition of otherwise-unreliable words (command names
#                      in a foreign accent) instead of guessing at misspellings.
#   PI_DICTATE_LANG    spoken language; "auto" (default) lets whisper detect it.
#                      Pin it ("ru", "en") when detection guesses wrong: whisper's
#                      own default is en, which renders other languages as English.
#   PI_DICTATE_LANGS   languages auto-detect may choose (default: any); any
#                      other detection is re-run in the first one listed
#   PI_DICTATE_VERBOSE 1 to print whisper chatter to stderr
set -uo pipefail

for _v in MODEL DEVICE MIC PROMPT LANG LANGS VERBOSE AUDIO BIN; do
  for _p in VOICE_ TA_DICTATE_; do _t="$_p$_v"; [ -n "${!_t:-}" ] && export "PI_DICTATE_$_v=${!_t}"; done
done
STATE_DIR="${TMPDIR:-/tmp}/pi-dictate"
AUDIO="$STATE_DIR/rec.wav"
PIDFILE="$STATE_DIR/ffmpeg.pid"
LOG="$STATE_DIR/ffmpeg.log"

MODEL="${PI_DICTATE_MODEL:-$HOME/.cache/whisper/ggml-large-v3-turbo-q5_0.bin}"
DEVICE="${PI_DICTATE_DEVICE:-}"
MIC_NAME="${PI_DICTATE_MIC:-}"

# Resolve the mic index at call time: AVFoundation indices depend on plug order.
resolve_device() {
  [ -n "$DEVICE" ] && return 0
  local names
  names="$(ffmpeg -f avfoundation -list_devices true -i "" 2>&1 |
    awk '/audio devices/{f=1;next} f && /\[[0-9]+\]/')"
  local pick
  if [ -n "$MIC_NAME" ]; then
    pick="$(printf '%s\n' "$names" | grep -F "$MIC_NAME" | head -1)"
  fi
  if [ -z "$pick" ]; then
    # Fall back to the first device that is not the iPhone or a webcam.
    pick="$(printf '%s\n' "$names" | grep -viE 'iPhone|Webcam|Camera|Desk View' | head -1)"
  fi
  local idx
  idx="$(printf '%s\n' "$pick" | sed -nE 's/^\[[^]]*\] \[([0-9]+)\].*/\1/p' | head -1)"
  [ -z "$idx" ] && idx="$(printf '%s\n' "$pick" | sed -nE 's/.*\[([0-9]+)\].*/\1/p' | head -1)"
  if [ -z "$idx" ]; then
    echo "dictate.sh: no usable audio input found (set PI_DICTATE_DEVICE or PI_DICTATE_MIC)" >&2
    echo "available:" >&2
    printf '%s\n' "$names" >&2
    return 1
  fi
  DEVICE="$idx"
}
# whisper-cli defaults to -l en, so ALWAYS pass a language: "auto" makes it
# detect. Without this, Russian speech is transcribed as English.
LANG_OPT=(-l "${PI_DICTATE_LANG:-auto}")

# Vocabulary hint: without it, "reload" spoken in a Russian accent comes back
# as Реловат / Lord / Pre-lo-ad / Roll up — a different spelling every time.
# Listing the command words makes whisper prefer them.
# Default OFF: a vocabulary prompt makes whisper hallucinate those words on
# silence, and it does not reliably fix foreign-accent words anyway.
# Set PI_DICTATE_PROMPT to enable it.
PROMPT_OPT=()
[ -n "${PI_DICTATE_PROMPT:-}" ] && PROMPT_OPT=(--prompt "$PI_DICTATE_PROMPT")

WHISPER_BIN="$(command -v whisper-cli || command -v whisper-cpp || true)"
if [ -z "$WHISPER_BIN" ]; then
  for cand in /opt/homebrew/bin/whisper-cli /opt/homebrew/opt/whisper-cpp/bin/whisper-cli; do
    [ -x "$cand" ] && WHISPER_BIN="$cand" && break
  done
fi

mkdir -p "$STATE_DIR"

die() { echo "dictate.sh: $*" >&2; exit 1; }

start() {
  resolve_device || return 1
  if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
    echo "already recording" >&2
    return 0
  fi
  rm -f "$AUDIO"
  ffmpeg -hide_banner -loglevel error -y \
    -f avfoundation -i ":$DEVICE" \
    -ac 1 -ar 16000 -c:a pcm_s16le "$AUDIO" >"$LOG" 2>&1 &
  echo $! >"$PIDFILE"
  sleep 0.3
  if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    # ffmpeg died immediately - surface why (usually mic permission)
    cat "$LOG" >&2 2>/dev/null
    rm -f "$PIDFILE"
    die "could not open microphone (device $DEVICE); grant Microphone access to your terminal in System Settings > Privacy & Security"
  fi
  return 0
}

stop_ffmpeg() {
  if [ -f "$PIDFILE" ]; then
    local pid; pid="$(cat "$PIDFILE")"
    # SIGINT lets ffmpeg finalize the wav container
    kill -INT "$pid" 2>/dev/null
    for _ in $(seq 1 40); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.05
    done
    kill -9 "$pid" 2>/dev/null
    rm -f "$PIDFILE"
  fi
}

transcribe_wav() {
  local wav="$1"
  if [ ! -s "$wav" ]; then
    # A very short capture (ffmpeg killed before writing any audio) is not an
    # error — treat it as an empty transcript so short presses stay graceful.
    echo ""
    return 0
  fi
  [ -x "$WHISPER_BIN" ] || die "whisper-cli not found; run: brew install whisper-cpp"
  [ -f "$MODEL" ] || die "model missing: $MODEL (set PI_DICTATE_MODEL)"

  # Reject near-silence up front: whisper hallucinates "*sad music*" on empty audio.
  local peak
  # volumedetect prints at "info" level, so -loglevel error hides it entirely.
  peak="$(ffmpeg -hide_banner -i "$wav" \
    -af volumedetect -f null - 2>&1 |
    grep -oE "max_volume: [^ ]+ dB" | tail -1 |
    grep -oE "\-?[0-9]+(\.[0-9]+)?|\-?inf" | head -1)"
  # No level at all, or digital silence (-inf): treat as "no speech".
  if [ -z "$peak" ] || [ "$peak" = "-inf" ] || [ "$peak" = "inf" ]; then
    if [ -z "$peak" ]; then
      # Could not measure: fall through to whisper rather than discarding audio.
      :
    else
      echo ""
      return 0
    fi
  fi
  if awk -v p="$peak" 'BEGIN{exit !(p < -55)}'; then
    echo ""
    return 0
  fi

  rm -f "$STATE_DIR/out.txt"
  if [ "${PI_DICTATE_VERBOSE:-0}" = "1" ]; then
    "$WHISPER_BIN" -m "$MODEL" -f "$wav" -otxt -of "$STATE_DIR/out" \
      ${LANG_OPT[@]+"${LANG_OPT[@]}"} ${PROMPT_OPT[@]+"${PROMPT_OPT[@]}"} >&2
  else
    "$WHISPER_BIN" -m "$MODEL" -f "$wav" -otxt -of "$STATE_DIR/out" \
      ${LANG_OPT[@]+"${LANG_OPT[@]}"} ${PROMPT_OPT[@]+"${PROMPT_OPT[@]}"} >"$STATE_DIR/whisper.log" 2>&1 ||
      die "whisper failed: $(tail -3 "$STATE_DIR/whisper.log" 2>/dev/null)"
  fi

  # Auto-detect may only pick a language from PI_DICTATE_LANGS (default: any):
  # short Russian clips are often detected as lv/pl/uk and come back in Latin
  # letters ("Tēs, tēs, raz, dva"). Anything else is re-run in the first one.
  if [ "${PI_DICTATE_LANG:-auto}" = "auto" ] && [ -f "$STATE_DIR/whisper.log" ]; then
    local detected allowed first
    detected="$(grep -oE 'auto-detected language: [a-z]+' "$STATE_DIR/whisper.log" | tail -1 | awk '{print $3}')"
    allowed="${PI_DICTATE_LANGS:-}"
    first="${allowed%%,*}"
    if [ -n "$detected" ] && [ -n "$first" ] && ! printf ',%s,' "$allowed" | grep -q ",$detected,"; then
      rm -f "$STATE_DIR/out.txt"
      "$WHISPER_BIN" -m "$MODEL" -f "$wav" -otxt -of "$STATE_DIR/out" -l "$first" \
        ${PROMPT_OPT[@]+"${PROMPT_OPT[@]}"} >>"$STATE_DIR/whisper.log" 2>&1 ||
        die "whisper failed: $(tail -3 "$STATE_DIR/whisper.log" 2>/dev/null)"
      echo "dictate.sh: detected '$detected' (not in $allowed), re-ran as $first" >>"$STATE_DIR/whisper.log"
    fi
  fi

  [ -f "$STATE_DIR/out.txt" ] || die "transcription produced no output"
  # Join lines, drop whisper's non-speech markers, and discard known
  # hallucinations that appear on silence (*sad music*, "Thank you.", etc.).
  local text
  text="$(tr '\n' ' ' <"$STATE_DIR/out.txt" |
    sed -E 's/\[(BLANK_AUDIO|SILENCE|MUSIC|NOISE|INAUDIBLE)\]/ /g;
            s/\*\(?[a-z ]{2,30}\)?\*/ /g;
            s/\((music|laughs|laughter|applause|silence|noise|inaudible|breathing|sad music)\)/ /g;
            s/[[:space:]]+/ /g; s/^ //; s/ $//')"
  case "$(printf '%s' "$text" | tr 'A-Z' 'a-z')" in
    ""|"thank you."|"thanks for watching!"|"thank you for watching."|"you")
      if [ -n "${PI_DICTATE_VERBOSE:-}" ]; then echo "dictate.sh: discarded '$text'" >&2; fi
      printf ''
      return 0
      ;;
  esac
  printf '%s' "$text"
}

transcribe() { transcribe_wav "$AUDIO"; }

transcribe_file() {
  local src="$1"
  [ -f "$src" ] || die "no such file: $src"
  local wav="$STATE_DIR/file.wav"
  ffmpeg -hide_banner -loglevel error -y -i "$src" \
    -ac 1 -ar 16000 -c:a pcm_s16le "$wav" || die "could not decode audio: $src"
  transcribe_wav "$wav"
}

case "${1:-once}" in
  start) start ;;
  stop)
    stop_ffmpeg
    text="$(transcribe)" || exit 1
    printf '%s\n' "$text"
    ;;
  cancel)
    stop_ffmpeg
    rm -f "$AUDIO" "$STATE_DIR/out.txt"
    echo "cancelled" >&2
    ;;
  once)
    secs="${2:-8}"
    start
    sleep "$secs"
    stop_ffmpeg
    transcribe
    printf '\n'
    ;;
  file)
    transcribe_file "${PI_DICTATE_AUDIO:-${2:-}}"
    printf '\n'
    ;;
  doctor)
    resolve_device || true
    echo "whisper: ${WHISPER_BIN:-MISSING}"
    echo "model:   $MODEL $([ -f "$MODEL" ] && echo "(ok)" || echo "(MISSING)")"
    echo "mic:     ${PI_DICTATE_MIC:-<none>} -> device ${DEVICE:-UNRESOLVED}"
    echo "state:   $STATE_DIR"
    echo "available microphones:"
    ffmpeg -f avfoundation -list_devices true -i "" 2>&1 |
      awk '/audio devices/{f=1;next} f && /\[[0-9]+\]/'
    exit 0   # ffmpeg -list_devices always exits non-zero; doctor is not an error
    ;;
  *)
    die "usage: dictate.sh {start|stop|cancel|once [secs]|file <path>|doctor}"
    ;;
esac
