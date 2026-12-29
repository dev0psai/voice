// voice: push-to-talk dictation for coding agents (pi and ta load this extension unchanged).
/**
 * voice-input.ts - push-to-talk dictation (an extension for pi and ta).
 *
 * Local-only STT: ffmpeg (AVFoundation mic) -> whisper.cpp (GGML large-v3-turbo)
 * via the recorder (bin/dictate.sh / dictate.cmd, see SCRIPT below). No API, no model quota,
 * works offline.
 *
 * Chords (also available as commands, which always work):
 *   ctrl+shift+space / alt+shift+space   toggle recording → transcript to editor
 *   alt+ctrl+space                        toggle recording → submit immediately
 *   /dictate [secs]      record N seconds (default 8) → editor
 *   /dictate-auto [secs] record N seconds → submit
 *   /dictate-cancel      abort a recording
 *   /voice-doctor        show recorder/model/mic diagnostics
 *
 * Every start/stop/failure is appended to ~/.pi/agent/voice.log.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const IS_WIN = process.platform === "win32";
// Settings: VOICE_* (this package's names); the older PI_DICTATE_* / TA_DICTATE_* also work. The
// recorder scripts read PI_DICTATE_*, so the others are copied there (they inherit this env).
for (const pre of ["TA_DICTATE_", "VOICE_"]) {
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith(pre) && v !== undefined) process.env[`PI_DICTATE_${k.slice(pre.length)}`] = v;
}
// The agent's data folder (ta and pi share it): TA_AGENT_DIR / PI_CODING_AGENT_DIR, else
// ~/.pi/agent when it exists, else ~/.config/ta/agent.
const DATA =
  process.env.TA_AGENT_DIR ??
  process.env.PI_CODING_AGENT_DIR ??
  (existsSync(join(homedir(), ".pi", "agent")) ? join(homedir(), ".pi", "agent") : join(homedir(), ".config", "ta", "agent"));
// Windows uses a cmd.exe recorder (ffmpeg dshow + whisper.cpp); macOS/Linux a shell script
// (ffmpeg AVFoundation + whisper.cpp). The recorder: PI_DICTATE_BIN, else one installed in the
// data folder's bin/ (dictate.*, or the older pi-dictate.* / ta-dictate.*), else this package's.
const EXT = IS_WIN ? "cmd" : "sh";
const PKG_BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const SCRIPT =
  process.env.PI_DICTATE_BIN ??
  [...["dictate", "pi-dictate", "ta-dictate"].map((n) => join(DATA, "bin", `${n}.${EXT}`)), join(PKG_BIN, `dictate.${EXT}`)].find((p) => existsSync(p)) ??
  join(PKG_BIN, `dictate.${EXT}`);
// cmd.exe + SSH stdout redirection is unreliable on Windows, so the recorder
// also writes the transcript to last.txt; read that when stdout comes back empty.
const LAST_TXT = join(homedir(), "AppData", "Local", "Temp", "pi-dictate", "last.txt");
const MODEL =
  process.env.PI_DICTATE_MODEL ??
  join(homedir(), ".cache", "whisper", "ggml-large-v3-turbo-q5_0.bin");
const LOG = join(DATA, "voice.log");

type RunResult = { code: number; stdout: string; stderr: string };

function log(line: string) {
  try {
    if (existsSync(LOG) && statSync(LOG).size > 1_000_000) {
      writeFileSync(LOG, "");
    }
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never break dictation */
  }
}

function run(args: string[], timeoutMs = 180_000): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = IS_WIN
      ? spawn("cmd.exe", ["/c", SCRIPT, ...args], { stdio: ["ignore", "pipe", "pipe"] })
      : spawn(SCRIPT, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err) });
    });
  });
}

const say = (ctx: any, text: string, kind: "info" | "warning" | "error" = "info") => {
  try {
    ctx.ui.notify(text, kind);
  } catch {
    /* no UI (print/rpc) */
  }
};

export default function (pi: ExtensionAPI) {
  let recording = false;
  let busy = false;
  let startedAt = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let ui: any; // last ctx with UI, for indicator updates from timers

  const clearIndicators = () => {
    if (!ui) return;
    try {
      ui.setStatus("voice", undefined);
      ui.setWidget("voice", undefined);
    } catch {
      /* ignore */
    }
  };

  const paintRecording = () => {
    if (!ui || !recording) return;
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    const stamp = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
    try {
      // Short footer text: five statuses share the row and the tail gets clipped.
      ui.setStatus("voice", `🎙${stamp}`);
      // Widget cannot be truncated away, so this is the real "it is live" signal.
      ui.setWidget(
        "voice",
        [`🎙 recording ${stamp} — ctrl+q again to stop, /dictate-cancel to discard`],
        { placement: "aboveEditor" },
      );
    } catch {
      /* ignore */
    }
  };

  const paintBusy = (label: string) => {
    if (!ui) return;
    try {
      ui.setStatus("voice", "🎙…");
      ui.setWidget("voice", [`🎙 ${label}`], { placement: "aboveEditor" });
    } catch {
      /* ignore */
    }
  };

  async function begin(ctx: any): Promise<boolean> {
    ui = ctx.ui;
    if (!existsSync(SCRIPT)) {
      say(ctx, `voice: recorder missing at ${SCRIPT}`, "error");
      log(`ERROR missing ${SCRIPT}`);
      return false;
    }
    const r = await run(["start"], 20_000);
    if (r.code !== 0) {
      const why = (r.stderr || "could not start recording").trim();
      say(ctx, `voice: ${why}`, "error");
      log(`ERROR start: ${why}`);
      return false;
    }
    recording = true;
    startedAt = Date.now();
    log("start");
    paintRecording();
    ticker = setInterval(paintRecording, 500);
    return true;
  }

  function stopTicker() {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
  }

  async function finish(ctx: any): Promise<string> {
    ui = ctx.ui;
    stopTicker();
    recording = false;
    paintBusy("transcribing…");
    busy = true;
    try {
      const r = await run(["stop"]);
      if (r.code !== 0) {
        const why = (r.stderr || "transcription failed").trim();
        say(ctx, `voice: ${why}`, "error");
        log(`ERROR stop: ${why}`);
        return "";
      }
      let text = r.stdout.trim();
      if (!text && IS_WIN) {
        // cmd.exe loses stdout under SSH/some terminals; the recorder mirrors
        // the transcript to last.txt for exactly this case.
        try {
          if (existsSync(LAST_TXT)) text = readFileSync(LAST_TXT, "utf8").trim();
        } catch {
          /* ignore */
        }
      }
      // Log the FULL transcript, not a preview: a truncated log reads like a
      // truncated dictation and makes real losses impossible to diagnose.
      log(text ? `ok ${text.length} chars: ${text}` : "ok but empty transcript");
      if (!text) {
        say(ctx, "voice: no speech recognised", "warning");
      }
      return text;
    } finally {
      busy = false;
      clearIndicators();
    }
  }

  async function abandon(ctx: any) {
    ui = ctx.ui;
    stopTicker();
    recording = false;
    clearIndicators();
    await run(["cancel"], 15_000);
    log("cancel");
  }

  // ---------------------------------------------------------------------------
  // Spoken command map: whisper never produces "/", so a phrase like
  // "model" or "reload" is translated into the real slash command and TYPED
  // into the editor (not submitted) so interactive pickers still work.
  // Add entries as you find phrases you actually say.
  // ---------------------------------------------------------------------------
  /**
   * Native voice actions: these perform the work directly through the
   * extension API, so nothing has to be typed or pressed with Enter.
   * "action" commands run immediately; "picker" commands open a dialog.
   */
  type VoiceAction = "reload" | "model" | "sessions" | "new" | "thinking" | "cancel";

  const VOICE_ACTIONS: Array<{ triggers: string[]; action: VoiceAction }> = [
    { triggers: ["перезагрузи", "перезагрузка", "релоад", "реловат", "lord", "pre load", "preload", "pre lo ad", "roll up", "rollup", "relod", "reload", "перезапусти", "перезапуск"], action: "reload" },
    { triggers: ["модель", "модел", "модэль", "выбрать модель", "сменить модель", "model", "change model", "select model"], action: "model" },
    { triggers: ["сессии", "список сессий", "sessions", "resume"], action: "sessions" },
    { triggers: ["новая сессия", "новый чат", "new session"], action: "new" },
    { triggers: ["уровень мышления", "thinking level", "thinking"], action: "thinking" },
    { triggers: ["отмена", "отмени", "стоп", "cancel", "stop"], action: "cancel" },
  ];

  const VOICE_COMMANDS: Array<{ triggers: string[]; command: string; note?: string }> = [
    { triggers: ["model", "модель", "модел", "модэль", "моделл", "сменить модель", "выбрать модель", "change model", "select model"], command: "/model" },
    { triggers: [
      "reload", "reload config", "релоад", "перезагрузи", "перезагрузка", "перезагрузить",
      "перезапуск", "перезапусти",
      // whisper's actual renderings of the spoken word "reload":
      "реловат", "реловать", "ріловат", "preload", "pre lo ad", "pre-lo-ad",
      "lord", "релод", "preload config",
      // more whisper renderings: "- Roll up." came from a real attempt
      "roll up", "rollup", "roll-up", "role up", "ралоап", "рол ап",
    ], command: "/reload" },
    { triggers: ["resume", "резюме", "продолжить сессию"], command: "/resume" },
    { triggers: ["sessions", "сессии", "список сессий"], command: "/sessions" },
    { triggers: ["new session", "новая сессия", "новый чат"], command: "/new" },
    { triggers: ["settings", "настройки"], command: "/settings" },
    { triggers: ["hotkeys", "хоткеи", "клавиши"], command: "/hotkeys" },
    { triggers: ["compact", "сожми", "сжатие"], command: "/compact" },
    { triggers: ["voice doctor", "доктор голоса", "диагностика голоса"], command: "/voice-doctor" },
    { triggers: ["dictate cancel", "отмена", "отмени"], command: "/dictate-cancel" },
    { triggers: ["quota", "квоты", "лимиты"], command: "/ai-quota" },
  ];

  // Words people put in front of a command that carry no meaning.
  const FILLERS = [
    "please", "пожалуйста", "давай", "давайте", "lets", "ok", "okay", "ну",
    "эй", "теперь", "now", "команда", "command", "slash", "слэш", "слеш",
  ];

  // Words that look like an argument to a command rather than a sentence.
  const ARG_WORDS = new Set([
    "main", "deep", "auto", "fast", "chat", "batch", "interactive", "next",
    "prev", "previous", "last", "list", "status", "usage", "cancel", "off",
    "on", "true", "false",
  ]);

  /** Normalise for matching: lower-case, strip punctuation, collapse spaces. */
  function normalise(s: string): string {
    return s
      .toLowerCase()
      .replace(/[.,!?;:"'`«»„“”()\[\]\-–—]/g, " ")
      .replace(/слэш|слеш|slash/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * If the whole utterance is just a command phrase, return the slash command.
   * Only matches when the phrase is the entire utterance (or starts with
   * "слэш/slash"), so ordinary sentences that merely contain the word
   * "model" are not hijacked.
   */
  /** Match a spoken phrase against the native action list. */
  function matchAction(raw: string): VoiceAction | null {
    let norm = normalise(raw);
    if (!norm) return null;
    for (;;) {
      const first = norm.split(" ")[0];
      if (!first || !FILLERS.includes(first)) break;
      norm = norm.slice(first.length).trim();
    }
    if (!norm) return null;

    const words = norm.split(" ");
    // Exact pass first, always wins.
    for (const entry of VOICE_ACTIONS) {
      for (const trig of entry.triggers) {
        const t = normalise(trig);
        if (!t) continue;
        if (norm === t) return entry.action;
        if (norm.startsWith(t + " ") && looksLikeArgument(norm.slice(t.length).trim())) {
          return entry.action;
        }
      }
    }
    // Phonetic pass (whisper's renderings of the same word).
    if (words.length > 3) return null;
    const hits = new Set<VoiceAction>();
    for (const entry of VOICE_ACTIONS) {
      for (const trig of entry.triggers) {
        const t = normalise(trig);
        if (!t || t.includes(" ")) continue;
        if (!looksLikeArgument(words.slice(1).join(" "))) continue;
        if (soundsLike(norm.replace(/ /g, ""), t)) hits.add(entry.action);
        else if (words.length === 1 && soundsLike(words[0], t)) hits.add(entry.action);
      }
    }
    return hits.size === 1 ? [...hits][0] : null;
  }

  function matchCommand(raw: string): string | null {
    const action = matchAction(raw);
    if (action) return `\u0000action:${action}`;
    let norm = normalise(raw);
    if (!norm) return null;

    // Drop leading filler so "давай модель" == "модель".
    for (;;) {
      const first = norm.split(" ")[0];
      if (!first || !FILLERS.includes(first)) break;
      norm = norm.slice(first.length).trim();
    }
    if (!norm) return null;

    const words = norm.split(" ");

    // PASS 1 — exact matching always wins, so "reload" can never be
    // confused with a phonetic neighbour like "model".
    for (const entry of VOICE_COMMANDS) {
      for (const trig of entry.triggers) {
        const t = normalise(trig);
        if (!t) continue;
        if (norm === t) return entry.command;
        if (norm.startsWith(t + " ") && looksLikeArgument(norm.slice(t.length).trim())) {
          return entry.command;
        }
      }
    }

    // PASS 2 — phonetic fallback for whisper's spellings of the SAME word
    // ("Реловат", "Lord", "Pre-lo-ad" for "reload"). Only single-word
    // triggers, short utterances, and only if exactly one command matches:
    // an ambiguous fuzzy hit is worse than typing.
    if (words.length > 3) return null;
    const matches = new Set<string>();
    for (const entry of VOICE_COMMANDS) {
      for (const trig of entry.triggers) {
        const t = normalise(trig);
        if (!t || t.includes(" ")) continue;
        const tail = words.slice(1).join(" ");
        if (!looksLikeArgument(tail)) continue;
        // Compare the spoken word, and also the words run together so
        // "pre lo ad" and "pre-lo-ad" both reach "preload".
        if (soundsLike(norm.replace(/ /g, ""), t)) matches.add(entry.command);
        else if (words.length === 1 && soundsLike(words[0], t)) matches.add(entry.command);
      }
    }
    return matches.size === 1 ? [...matches][0] : null;
  }

  /** Levenshtein distance, capped for short words. */
  function editDistance(a: string, b: string): number {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (Math.abs(m - n) > 3) return 99;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[n];
  }

  /**
   * Phonetic key so different spellings of the same spoken word collapse
   * together: "reload", "relod", "relovat", "preload" -> similar keys.
   * Cyrillic is transliterated first so Russian attempts match too.
   */
  function phoneticKey(word: string): string {
    let w = word.toLowerCase();
    const map: Record<string, string> = {
      а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z",
      и: "i", й: "i", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
      с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "c", ч: "ch", ш: "sh",
      щ: "sh", ъ: "", ы: "i", ь: "", э: "e", ю: "u", я: "a",
    };
    w = [...w].map((c) => map[c] ?? c).join("");
    // Collapse the sounds whisper routinely mixes up.
    w = w
      .replace(/ph/g, "f")
      .replace(/[ck]/g, "k")
      .replace(/q/g, "k")
      .replace(/x/g, "ks")
      .replace(/w/g, "v")
      .replace(/y/g, "i")
      .replace(/j/g, "i")
      .replace(/oo/g, "u")
      .replace(/[^a-z0-9]/g, "")
      .replace(/(.)\1+/g, "$1");
    // Keep the consonant skeleton: vowels carry the most noise.
    const skeleton = w.replace(/[aeiou]/g, "");
    return skeleton.length >= 2 ? skeleton : w;
  }

  /**
   * Is `word` a plausible mis-hearing of `target`?
   *
   * Rules, in order:
   *  - identical -> yes
   *  - same length: allow 1 edit (a dropped/added/duplicated letter)
   *  - one letter shorter (whisper clipped the first letter): compare the
   *    remainders
   *  - otherwise no: two different words must not collapse into each other
   */
  function soundsLike(word: string, target: string): boolean {
    if (!word || !target) return false;
    if (word === target) return true;
    const a = phoneticKey(word);
    const b = phoneticKey(target);
    if (!a || !b) return false;
    if (a === b) return true;

    const delta = a.length - b.length;
    if (delta === 0) return editDistance(a, b) <= 1;
    // whisper sometimes clips leading letters ("перезагрузи" -> "езагрузи").
    // Compare against a suffix of the target so the clipped form still lands.
    if (delta < 0) {
      for (let skip = 1; skip <= 2 && skip < b.length; skip++) {
        const tail = b.slice(skip);
        if (Math.abs(a.length - tail.length) > 1) continue;
        if (editDistance(a, tail) <= 1) return true;
      }
      return false;
    }
    if (delta === 1) return editDistance(a, b.slice(1)) <= 1;
    return false;
  }

  /**
   * Does the text after a trigger look like an argument ("LLM-Main", "2",
   * "main") rather than the rest of a sentence?  /**
   * Does the text after a trigger look like an argument ("LLM-Main", "2",
   * "main") rather than the rest of a sentence? Keeps "модель LLM-Main" a
   * command while "the model is slow" is not.
   */
  function looksLikeArgument(rest: string): boolean {
    if (!rest) return true;
    if (/[\d\-_.]/.test(rest)) return true;
    for (const word of rest.split(/\s+/)) {
      if (!word) continue;
      if (ARG_WORDS.has(word.toLowerCase())) return true;
      if (/^[A-Z]{2,}$/.test(word)) return true;
    }
    return false;
  }

  /**
   * Perform a spoken command for real.
   * /reload -> ctx.reload(), model -> pi.setModel() via a picker dialog.
   */
  async function runVoiceAction(
    ctx: ExtensionCommandContext,
    action: VoiceAction,
    said: string,
  ) {
    log(`voice-action: "${said.slice(0, 60)}" -> ${action}`);
    // Dispatch through a registered command: only command handlers receive a
    // full ExtensionCommandContext (with reload()/newSession()), while the
    // shortcut path only gets a plain ExtensionContext.
    const cmd = {
      reload: "/voice-reload",
      model: "/voice-model",
      sessions: "/voice-sessions",
      new: "/voice-new",
      thinking: "/voice-thinking",
      cancel: "/voice-cancel",
    }[action];
    try {
      pi.sendUserMessage(cmd, { expandPromptTemplates: true });
    } catch (err) {
      log(`voice-action: dispatch failed ${String(err)}`);
      say(ctx, `voice: ${action} failed: ${String(err)}`, "error");
    }
  }

  async function deliver(ctx: ExtensionCommandContext, text: string, submit: boolean) {
    if (!text) return;
    const command = matchCommand(text);
    if (command) {
      // Native actions run for real through the extension API - no Enter.
      if (command.startsWith("\u0000action:")) {
        const action = command.slice("\u0000action:".length) as VoiceAction;
        await runVoiceAction(ctx, action, text);
        return;
      }
      // Built-in TUI commands that have no extension-API equivalent: type
      // them and let the user press Enter.
      const needsPicker = /^\/(model|resume|sessions|settings|hotkeys|compact)\b/.test(command);
      ctx.ui.setEditorText(command);
      log(`voice-command: "${text.slice(0, 60)}" -> ${command}`);
      say(
        ctx,
        needsPicker
          ? `voice: ${command} — arrows to choose, Enter to run`
          : `voice: ${command} — press Enter to run`,
        "info",
      );
      return;
    }
    if (!submit) {
      // NOTE: leaving text in the editor means a following slash command is
      // submitted as "<buffer>\n\n/cmd", which pi no longer treats as a
      // command (isExtensionCommand requires the text to start with "/").
      // Prepend nothing when a stale buffer is only whitespace, and tell the
      // user to clear it so the next command still works.
      const existing = ctx.ui.getEditorText().trim();
      ctx.ui.setEditorText(existing ? `${existing} ${text}` : text);
      say(
        ctx,
        existing
          ? "voice: appended to editor — press ctrl+u to clear before running another /command"
          : "voice: transcript in editor — edit, then Enter",
        "info",
      );
      return;
    }
    if (ctx.isIdle()) {
      pi.sendUserMessage(text);
    } else {
      pi.sendUserMessage(text, { deliverAs: "steer" });
      say(ctx, `voice (steer): ${text}`, "info");
    }
  }

  async function toggle(ctx: any, submit: boolean) {
    ui = ctx.ui;
    if (busy) {
      say(ctx, "voice: still transcribing…", "warning");
      return;
    }
    if (!recording) {
      await begin(ctx);
      return;
    }
    const text = await finish(ctx);
    await deliver(ctx as ExtensionCommandContext, text, submit);
  }

  const registered: string[] = [];
  const viaShortcut = (key: string, submit: boolean, desc: string) => {
    try {
      pi.registerShortcut(key, {
        description: desc,
        handler: async (ctx) => toggle(ctx, submit),
      });
      registered.push(key);
      return true;
    } catch (err) {
      log(`WARN could not register ${key}: ${String(err)}`);
      return false;
    }
  };

  // Kitty-protocol chords: only work when the terminal negotiates the protocol.
  // In a legacy terminal ctrl+shift+space collapses to a bare NUL and is
  // indistinguishable from ctrl+space, so these are best-effort only.
  // Best-effort on machines whose terminal truly negotiates kitty protocol.
  // On THIS Mac they are dead (macOS hotkeys / Ghostty option handling), so
  // they are never advertised in the banner.
  viaShortcut("ctrl+shift+space", false, "Voice: toggle (transcript → editor)");
  viaShortcut("alt+shift+space", false, "Voice: toggle (transcript → editor)");
  viaShortcut("alt+ctrl+space", true, "Voice: toggle and submit");

  // Legacy/hostile terminals deliver ctrl+letter as fixed byte sequences that
  // survive any modifier handling — and macOS does NOT claim ctrl+q. This is
  // the primary binding.
  // NOTE: ctrl+j is deliberately NOT bound here: it is the built-in
  // tui.input.newLine shortcut (ctrl+j == newline), and binding it would break
  // inserting line breaks in the editor.
  viaShortcut("ctrl+q", true, "Voice: toggle and submit");

  // Raw-byte listener: catches ctrl+shift+space even where it arrives as NUL
  // and no shortcut layer sees it, and lets alt+space work when a shortcut
  // registration lost a conflict against another extension.
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ui = ctx.ui;
    log(`session_start registered=[${registered.join(", ")}]`);
    try {
      ctx.ui.onTerminalInput((data) => {
        // Diagnostic: record every byte so a failed chord can be diagnosed from
        // the log instead of guesswork. Remove once the binding is settled.
        // Log only control/escape input, never ordinary typing, so a chord that
        // fails leaves a record instead of requiring another guess.
        const looksLikeChord = [...data].some((ch) => {
          const c = ch.codePointAt(0) ?? 32;
          return c < 32 || c === 127 || data.startsWith("\x1b");
        });
        if (looksLikeChord) {
          const hex = [...data].map((b) => b.toString(16).padStart(2, "0")).join(" ");
          log(`trace ${hex}   ${JSON.stringify(data)}`);
        }
        // Only intercept the exact sequences we own; never eat typing.
        const F13 = "\x1b[57383u";      // Stream Deck key 1 (kitty functional codepoint)
        const F14 = "\x1b[57384u";      // Stream Deck key 2
        const F15 = "\x1b[57385u";      // Stream Deck key 3
        const isToggle = data === "\x1b " || data === "\x1b[32;6u" || data === F13 || data === F15;
        const isSubmit = data === "\x11" || data === "\x1b[32;7u" || data === F14;
        if (!isToggle && !isSubmit) return undefined;
        log(`raw-key ${JSON.stringify(data)} -> ${isSubmit ? "submit" : "toggle"}`);
        void toggle(ctx, isSubmit);
        return { consume: true };
      });
      log("raw key listener installed");
    } catch (err) {
      log(`WARN raw listener failed: ${String(err)}`);
    }
    const hint = "ctrl+q";
    say(ctx, `🎙 voice ready — ${hint} to record, ${hint} to submit`, "info");
  });

  const record = async (
    secsRaw: string | undefined,
    ctx: ExtensionCommandContext,
    submit: boolean,
  ) => {
    const secs = Math.max(1, Math.min(300, Number(secsRaw) || 8));
    if (recording || busy) {
      const text = await finish(ctx);
      await deliver(ctx, text, submit);
      return;
    }
    if (!(await begin(ctx))) return;
    say(ctx, `🎙 recording ${secs}s`, "info");
    await new Promise((r) => setTimeout(r, secs * 1000));
    if (!recording) return; // cancelled mid-way
    const text = await finish(ctx);
    await deliver(ctx, text, submit);
  };

  pi.registerCommand("dictate", {
    description: "Record N seconds (default 8) and put the transcript in the editor",
    handler: async (args, ctx) => record(args, ctx, false),
  });

  pi.registerCommand("dictate-auto", {
    description: "Record N seconds (default 8) and submit the transcript immediately",
    handler: async (args, ctx) => record(args, ctx, true),
  });

  pi.registerCommand("dictate-cancel", {
    description: "Abort a voice recording in progress",
    handler: async (_args, ctx) => {
      if (recording || busy) await abandon(ctx);
      else say(ctx, "voice: not recording", "info");
    },
  });

  // --- Native voice commands: dispatched by the voice layer, but usable
  // --- directly as slash commands too (/voice-reload etc).
  pi.registerCommand("voice-reload", {
    description: "Reload extensions, skills, prompts and themes (voice action)",
    handler: async (_args, ctx) => {
      say(ctx, "🎙 reloading…", "info");
      await ctx.reload();
      log("voice-action: reload done");
    },
  });

  pi.registerCommand("voice-model", {
    description: "Pick a model with a dialog (voice action)",
    handler: async (_args, ctx) => {
      const scoped = ctx.scopedModels?.length ? ctx.scopedModels : null;
      const models = scoped ? scoped.map((s) => s.model) : ctx.modelRegistry.getAvailable();
      if (!models.length) {
        say(ctx, "voice: no models available", "warning");
        return;
      }
      const current = ctx.model;
      const labels = models.map((m) => {
        const id = `${m.provider}/${m.id}`;
        return m.id === current?.id ? `${id}  <- current` : id;
      });
      const choice = await ctx.ui.select("Model:", labels);
      if (!choice) return;
      const picked = models[labels.indexOf(choice)];
      if (!picked) return;
      const ok = await pi.setModel(picked);
      say(ctx, ok ? `🎙 model -> ${picked.provider}/${picked.id}` : `voice: no API key for ${picked.id}`, ok ? "info" : "error");
    },
  });

  pi.registerCommand("voice-new", {
    description: "Start a new session (voice action)",
    handler: async (_args, ctx) => {
      await ctx.newSession();
      say(ctx, "🎙 new session", "info");
    },
  });

  pi.registerCommand("voice-thinking", {
    description: "Set the thinking level from a dialog (voice action)",
    handler: async (_args, ctx) => {
      const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
      const choice = await ctx.ui.select(`Thinking level (now: ${pi.getThinkingLevel()}):`, levels);
      if (!choice) return;
      pi.setThinkingLevel(choice as any);
      say(ctx, `🎙 thinking -> ${choice}`, "info");
    },
  });

  pi.registerCommand("voice-cancel", {
    description: "Cancel an in-progress voice recording (voice action)",
    handler: async (_args, ctx) => {
      if (recording || busy) {
        await abandon(ctx);
        say(ctx, "🎙 recording cancelled", "info");
      } else {
        say(ctx, "voice: nothing to cancel", "info");
      }
    },
  });

  pi.registerCommand("voice-sessions", {
    description: "List sessions (voice action)",
    handler: async (_args, ctx) => {
      ctx.ui.setEditorText("/sessions");
      say(ctx, "voice: /sessions - press Enter to run", "info");
    },
  });

  pi.registerCommand("voice-match", {
    description: "Test how a phrase maps to a slash command (voice command map)",
    handler: async (args, ctx) => {
      if (!args.trim()) {
        const map = VOICE_COMMANDS.map((c) => `${c.command} ← ${c.triggers.join(", ")}`).join("\n");
        say(ctx, `voice command map:\n${map}`, "info");
        return;
      }
      const m = matchCommand(args);
      say(ctx, m ? `"${args}" -> ${m}` : `"${args}" -> not a command (goes to agent)`, "info");
    },
  });

  pi.registerCommand("voice-doctor", {
    description: "Show voice input diagnostics (recorder, model, mic, shortcuts, log)",
    handler: async (_args, ctx) => {
      const ok = (label: string, value: string, good: boolean) =>
        `${good ? "✅" : "❌"} ${label}: ${value}`;
      const devs: string[] = [];
      await new Promise<void>((resolve) => {
        const child = spawn("ffmpeg", ["-f", "avfoundation", "-list_devices", "true", "-i", ""], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const push = (d: Buffer) => {
          for (const line of String(d).split("\n")) {
            const m = line.match(/\[(\d+)\] (.+)$/);
            if (m) devs.push(`${m[1]}=${m[2]}`);
          }
        };
        child.stdout.on("data", push);
        child.stderr.on("data", push);
        child.on("close", () => resolve());
        child.on("error", () => resolve());
      });
      const audio = devs.filter((d) => /Microphone|Mic\b|iPhone/i.test(d));
      const lines = [
        ok("recorder", SCRIPT, existsSync(SCRIPT)),
        ok(
          "model",
          `${MODEL}${existsSync(MODEL) ? ` (${Math.round(statSync(MODEL).size / 1e6)} MB)` : ""}`,
          existsSync(MODEL),
        ),
        ok("chords", registered.join(", ") || "none", registered.length > 0),
        `ℹ audio devices: ${audio.join("  ") || "none found"} — index comes from VOICE_DEVICE`,
        `ℹ recording now: ${recording}  transcribing: ${busy}`,
      ];
      try {
        const tail = readFileSync(LOG, "utf8").trim().split("\n").slice(-6);
        lines.push("", ...tail.map((l) => `  ${l}`));
      } catch {
        lines.push("", "  (no log yet)");
      }
      say(ctx, lines.join("\n"), "info");
      ctx.ui.setWidget("voice", lines, { placement: "belowEditor" });
      setTimeout(() => {
        try {
          ctx.ui.setWidget("voice", undefined);
        } catch {}
      }, 20_000);
    },
  });

  pi.registerTool({
    name: "transcribe_audio",
    label: "Transcribe audio",
    description:
      "Transcribe a local audio/video file to text with whisper.cpp (local, offline). Use when the user references a recording, voice memo, or call audio.",
    promptSnippet: "Transcribe a local audio file to text (local whisper.cpp)",
    promptGuidelines: [
      "Use transcribe_audio when the user points at an audio or video file and wants to know what was said in it.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "Path to the audio or video file" }),
      language: Type.Optional(
        Type.String({ description: "Language code such as en or ru; omit to auto-detect" }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const target = params.path.startsWith("~")
        ? join(homedir(), params.path.slice(1))
        : params.path;
      if (!existsSync(target)) {
        return { content: [{ type: "text", text: `No such file: ${target}` }], details: {} };
      }
      const env = { ...process.env };
      if (params.language) env.PI_DICTATE_LANG = params.language;
      const result = await new Promise<RunResult>((resolve) => {
        const child = IS_WIN
          ? spawn("cmd.exe", ["/c", SCRIPT, "file", target], {
              stdio: ["ignore", "pipe", "pipe"],
              env,
            })
          : spawn("bash", ["-lc", `PI_DICTATE_AUDIO="$1" exec "$0" file`, SCRIPT, target], {
              stdio: ["ignore", "pipe", "pipe"],
              env,
            });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        signal?.addEventListener("abort", () => child.kill("SIGKILL"));
        child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
        child.on("error", (err) => resolve({ code: -1, stdout: "", stderr: String(err) }));
      });
      const text = result.stdout.trim();
      log(`file ${target} -> ${result.code === 0 ? `${text.length} chars` : "failed"}`);
      return {
        content: [
          {
            type: "text",
            text:
              result.code === 0 && text
                ? text
                : `Transcription failed: ${(result.stderr || "unknown error").trim().slice(0, 500)}`,
          },
        ],
        details: { path: target, model: MODEL },
      };
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (recording) await abandon(ctx);
  });
}
