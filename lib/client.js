window.__ModuleLoader__.load({
  id: "dsh-reply-voice",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const PROXY = "http://127.0.0.1:19880";
    const SENTENCE_LIMIT = 200;

    class SpeechSentences {
      constructor(limit) {
        this.limit = limit;
        this.pending = "";
      }
      push(text) {
        this.pending = (this.pending + text).trimStart();
        const sentences = [];
        for (;;) {
          const points = Array.from(this.pending);
          const end = points.findIndex((point) => /[。！？!?；;\n]/u.test(point));
          const period = this.pending.search(/\.(?:\s|$)/u);
          const periodEnd = period < 0 ? -1 : Array.from(this.pending.slice(0, period + 1)).length - 1;
          const boundary = end < 0 ? periodEnd : periodEnd < 0 ? end : Math.min(end, periodEnd);
          const size = boundary >= 0 ? Math.min(boundary + 1, this.limit) : points.length >= this.limit ? this.limit : 0;
          if (size === 0) break;
          const sentence = points.slice(0, size).join("").trim();
          this.pending = points.slice(size).join("").trimStart();
          if (/[\p{L}\p{N}]/u.test(sentence)) sentences.push(sentence);
        }
        return sentences;
      }
      finish() {
        const text = this.pending.trim();
        this.pending = "";
        return /[\p{L}\p{N}]/u.test(text) ? [text] : [];
      }
    }

    function createPlayer() {
      let context;
      let nextTime = 0;
      const nodes = new Map();
      let unlockAttempted = false;
      let unlockResult = "unknown";

      async function ensure() {
        if (!context) context = new AudioContext();
        if (context.state === "suspended") {
          unlockAttempted = true;
          try {
            await context.resume();
            unlockResult = context.state === "running" ? "resumed" : context.state;
          } catch (error) {
            unlockResult = "resume-failed:" + (error && error.message ? error.message : String(error));
            throw error;
          }
        } else if (!unlockAttempted) {
          unlockAttempted = true;
          unlockResult = context.state;
        }
        return context;
      }

      return {
        getUnlockResult: () => unlockResult,
        // Decodes and schedules the clip right after whatever is already
        // scheduled, then resolves with { done }. done resolves when the clip
        // has finished playing. Scheduling early lets the next sentence be
        // placed on the timeline while the current one is still playing.
        async startWav(bytes) {
          const ctx = await ensure();
          const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          const audioBuffer = await ctx.decodeAudioData(copy);
          const source = ctx.createBufferSource();
          const done = new Promise((resolve) => {
            nodes.set(source, resolve);
            source.onended = () => {
              nodes.delete(source);
              resolve();
            };
          });
          source.buffer = audioBuffer;
          source.connect(ctx.destination);
          const at = Math.max(ctx.currentTime, nextTime);
          nextTime = at + audioBuffer.duration;
          source.start(at);
          return { done: done };
        },
        async playWav(bytes) {
          const started = await this.startWav(bytes);
          return started.done;
        },
        stop() {
          for (const [source, finish] of [...nodes]) {
            try { source.stop(); } catch (_) {}
            finish();
          }
          nodes.clear();
          nextTime = 0;
        },
        async close() {
          this.stop();
          if (context && context.state !== "closed") {
            try { await context.close(); } catch (_) {}
          }
          context = undefined;
        },
      };
    }

    // ---- synthesis timing monitor (browser side, memory only) ----
    const CLIENT_TIMING_LIMIT = 100;
    const clientTimings = [];
    function recordClientTiming(entry) {
      clientTimings.push(entry);
      while (clientTimings.length > CLIENT_TIMING_LIMIT) clientTimings.shift();
      if (globalThis.__dshReplyVoice) globalThis.__dshReplyVoice.timings = clientTimings;
    }

    // ---- small loading indicator while a sentence is being synthesized ----
    let loadingCount = 0;
    let loadingEl = null;
    function ensureLoadingEl() {
      if (loadingEl && loadingEl.isConnected) return loadingEl;
      if (typeof document === "undefined" || !document.body) return null;
      if (!document.getElementById("dsh-reply-voice-spin-style")) {
        const style = document.createElement("style");
        style.id = "dsh-reply-voice-spin-style";
        style.textContent = "@keyframes dsh-reply-voice-spin{to{transform:rotate(360deg)}}";
        document.head.appendChild(style);
      }
      const el = document.createElement("div");
      el.id = "dsh-reply-voice-loading";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      el.style.cssText = [
        "position:fixed", "right:16px", "bottom:16px", "z-index:2147483000",
        "display:none", "align-items:center", "gap:6px",
        "padding:4px 10px", "border-radius:999px",
        "background:rgba(32,33,36,0.78)", "color:#fff",
        "font:12px/1.4 system-ui,sans-serif", "pointer-events:none",
        "box-shadow:0 1px 4px rgba(0,0,0,0.25)",
      ].join(";");
      const spin = document.createElement("span");
      spin.style.cssText = "width:12px;height:12px;border-radius:50%;border:2px solid rgba(255,255,255,0.35);border-top-color:#fff;display:inline-block;animation:dsh-reply-voice-spin 0.8s linear infinite";
      const label = document.createElement("span");
      label.textContent = "\u8bed\u97f3\u5408\u6210\u4e2d";
      el.appendChild(spin);
      el.appendChild(label);
      document.body.appendChild(el);
      loadingEl = el;
      return el;
    }
    function loadingBegin() {
      loadingCount += 1;
      try {
        const el = ensureLoadingEl();
        if (el) el.style.display = "flex";
      } catch (_) {}
    }
    function loadingEnd() {
      loadingCount = Math.max(0, loadingCount - 1);
      if (loadingCount === 0 && loadingEl) loadingEl.style.display = "none";
    }
    function loadingReset() {
      loadingCount = 0;
      if (loadingEl) loadingEl.style.display = "none";
    }

    async function synthesize(text, signal) {
      const t0 = performance.now();
      const res = await fetch(PROXY + "/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text }),
        signal: signal,
      });
      if (!res.ok) throw new Error("tts-http-" + res.status);
      const data = await res.json();
      if (!data || !data.audio_url) throw new Error(data && data.reason ? data.reason : "tts-empty");
      const tTts = performance.now();
      const audioRes = await fetch(PROXY + data.audio_url, { signal: signal });
      if (!audioRes.ok) throw new Error("audio-http-" + audioRes.status);
      const buf = await audioRes.arrayBuffer();
      const tEnd = performance.now();
      const timing = {
        at: new Date().toISOString(),
        chars: text.length,
        client_total_ms: Math.round(tEnd - t0),
        client_tts_ms: Math.round(tTts - t0),
        client_fetch_audio_ms: Math.round(tEnd - tTts),
        synth_ms: typeof data.synth_ms === "number" ? data.synth_ms : null,
        worker_synth_s: typeof data.worker_synth_s === "number" ? data.worker_synth_s : null,
        audio_seconds: typeof data.audio_seconds === "number" ? data.audio_seconds : null,
        host_overhead_ms: typeof data.host_overhead_ms === "number" ? data.host_overhead_ms : null,
        queued_ahead: typeof data.queued_ahead === "number" ? data.queued_ahead : null,
        rtf: typeof data.rtf === "number" ? data.rtf : null,
        stages: data.stages || null,
        first_after_load: data.first_after_load === true,
        preview: text.slice(0, 30),
      };
      return { wav: new Uint8Array(buf), timing: timing };
    }
    class ReplySpeaker {
      constructor(player) {
        this.player = player;
        this.sentences = new SpeechSentences(SENTENCE_LIMIT);
        // Synthesis runs one sentence at a time, in order, and moves on as soon
        // as a sentence is synthesized. Playback is scheduled separately, in the
        // same order, so the next sentence is synthesized while the current one
        // is still playing instead of after it has finished.
        this.synthQueue = Promise.resolve();
        this.scheduleQueue = Promise.resolve();
        this.abort = new AbortController();
        this.text = "";
        this.turn = 0;
        this.step = 0;
        this.spokenKeys = new Set();
        this.lastUnlock = "unknown";
        this.lastError = null;
        this.stats = { spoken: 0, blocked: 0, failed: 0 };
      }

      resetSpeech() {
        loadingReset();
        this.abort.abort();
        this.abort = new AbortController();
        this.player.stop();
        this.synthQueue = Promise.resolve();
        this.scheduleQueue = Promise.resolve();
        this.sentences = new SpeechSentences(SENTENCE_LIMIT);
        this.text = "";
      }

      noteFailure(error, signal) {
        const message = error && error.message ? error.message : String(error);
        this.lastError = message;
        this.lastUnlock = this.player.getUnlockResult();
        if (/NotAllowedError|not allowed|autoplay|resume-failed/i.test(message) || String(this.lastUnlock).startsWith("resume-failed")) {
          this.stats.blocked += 1;
          console.warn("[reply-voice] autoplay/permission blocked", { message: message, unlock: this.lastUnlock });
        } else if (!signal.aborted) {
          this.stats.failed += 1;
          console.warn("[reply-voice] synthesize/play failed", { message: message, unlock: this.lastUnlock });
        }
      }

      speak(sentence) {
        const signal = this.abort.signal;

        const synthesized = this.synthQueue.then(async () => {
          if (signal.aborted) return null;
          let loading = false;
          try {
            loadingBegin();
            loading = true;
            const result = await synthesize(sentence, signal);
            const timing = result.timing;
            recordClientTiming(timing);
            const synthMs = timing.synth_ms !== null ? timing.synth_ms : timing.client_tts_ms;
            const st = timing.stages;
            console.info(
              "[reply-voice] synth " + synthMs + " ms, audio " + (timing.audio_seconds !== null ? timing.audio_seconds : "?") +
              " s, chars " + timing.chars +
              " (client " + timing.client_total_ms + " ms, worker " + (timing.worker_synth_s !== null ? timing.worker_synth_s : "?") +
              " s, rtf " + (timing.rtf !== null ? timing.rtf : "?") +
              (timing.queued_ahead ? ", queued behind " + timing.queued_ahead : "") +
              (st ? ", stages ref/prompt " + st.ref_prompt_s + " text " + st.text_s + " semantic " + st.semantic_s + " decode " + st.decode_s : "") +
              ") \"" + timing.preview + "\""
            );
            loadingEnd();
            loading = false;
            if (signal.aborted) return null;
            return result;
          } catch (error) {
            if (loading) { loadingEnd(); loading = false; }
            this.noteFailure(error, signal);
            return null;
          }
        });
        // The next sentence starts synthesizing when this one has been
        // synthesized, not when this one has finished playing.
        this.synthQueue = synthesized.then(() => {}, () => {});

        const scheduled = this.scheduleQueue.then(async () => {
          const result = await synthesized;
          if (!result || signal.aborted) return null;
          try {
            const started = await this.player.startWav(result.wav);
            if (signal.aborted) {
              this.player.stop();
              return null;
            }
            this.lastUnlock = this.player.getUnlockResult();
            started.done.then(() => {
              if (signal.aborted) return;
              this.stats.spoken += 1;
              console.info("[reply-voice] played", {
                chars: sentence.length,
                unlock: this.lastUnlock,
                preview: sentence.slice(0, 40),
              });
            }, () => {});
            return started;
          } catch (error) {
            this.noteFailure(error, signal);
            return null;
          }
        });
        // The next sentence may be scheduled once this one is on the timeline.
        // It does not wait for this one to finish playing.
        this.scheduleQueue = scheduled.then(() => {}, () => {});
      }

      accept(entries) {
        for (const row of entries) {
          const event = row.event;
          if (!event) continue;
          if (event.type === "turn/start") {
            this.turn = event.data.turn;
            continue;
          }
          if (event.type === "assistant/attempt" && event.data.turn === this.turn) {
            this.step = event.data.step;
            this.resetSpeech();
            continue;
          }
          if (event.type === "assistant/live-chunk" && event.data.turn === this.turn) {
            if (event.data.step !== this.step) {
              this.step = event.data.step;
              this.resetSpeech();
            }
            const chunk = event.data.chunk;
            if (chunk && chunk.type === "text-delta" && typeof chunk.text === "string") {
              this.text += chunk.text;
              for (const sentence of this.sentences.push(chunk.text)) this.speak(sentence);
            }
            if (chunk && chunk.type === "finish" && chunk.reason && (chunk.reason.kind === "aborted" || chunk.reason.kind === "error")) {
              this.resetSpeech();
            }
            continue;
          }
          if (event.type === "assistant/message" && event.data.turn === this.turn) {
            const key = event.data.turn + ":" + event.data.step;
            if (this.spokenKeys.has(key)) continue;
            this.spokenKeys.add(key);
            if (event.data.interrupted) {
              this.resetSpeech();
              continue;
            }
            const text = (event.data.message.content || [])
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("");
            if (text.startsWith(this.text)) {
              for (const sentence of this.sentences.push(text.slice(this.text.length))) this.speak(sentence);
              this.text = text;
            }
            for (const sentence of this.sentences.finish()) this.speak(sentence);
          }
        }
      }
    }
    function watchSession(ctx, sessionId, player) {
      const binding = ctx.sessions.binding(sessionId);
      if (!binding) {
        console.info("[reply-voice] session binding not ready", sessionId);
        return null;
      }
      const speaker = new ReplySpeaker(player);
      const snapshot = binding.eventSource.getSnapshot();
      let revision = snapshot.revision;
      const maxSeq = snapshot.entries.reduce((m, entry) => Math.max(m, entry.event.seq), -1);
      speaker.spokenKeys.add("bootstrap:" + maxSeq);
      console.info("[reply-voice] watching session", sessionId, "from seq", maxSeq);

      return binding.eventSource.subscribe(() => {
        const next = binding.eventSource.getSnapshot();
        if (next.revision === revision) return;
        revision = next.revision;
        const change = next.change;
        if (change && change.kind === "append" && change.entries) speaker.accept(change.entries);
        else if (change && change.kind === "settle-assistant" && change.entry) speaker.accept([change.entry]);
        else if (change && change.kind === "replace") speaker.resetSpeech();
      });
    }

    const inject = ["sessions", "uiSession"];

    function apply(ctx) {
      const player = createPlayer();
      const watches = new Map();

      const sync = () => {
        const snap = ctx.uiSession.adapter.current.getSnapshot();
        const current = snap && snap.key;
        for (const [id, stop] of [...watches]) {
          if (id !== current) {
            stop();
            watches.delete(id);
          }
        }
        if (current && !watches.has(current)) {
          const stop = watchSession(ctx, current, player);
          if (stop) watches.set(current, stop);
        }
      };

      ctx.effect(() => {
        sync();
        const unsubCurrent = ctx.uiSession.adapter.current.subscribe(sync);
        const unsubList = ctx.sessions.list.subscribe(sync);
        globalThis.__dshReplyVoice = {
          proxy: PROXY,
          timings: clientTimings,
          async serverTimings() {
            const res = await fetch(PROXY + "/timings");
            return res.json();
          },
          getUnlock: () => player.getUnlockResult(),
          async ping() {
            const res = await fetch(PROXY + "/health");
            return res.json();
          },
          async speakTest(text) {
            loadingBegin();
            let result;
            try {
              result = await synthesize(text || "这是回复语音插件的试听。", new AbortController().signal);
            } finally {
              loadingEnd();
            }
            recordClientTiming(result.timing);
            await player.playWav(result.wav);
            return { unlock: player.getUnlockResult(), timing: result.timing };
          },
        };
        console.info("[reply-voice] client armed; diagnostics at globalThis.__dshReplyVoice");
        return async () => {
          unsubCurrent(); unsubList();
          for (const stop of watches.values()) stop();
          watches.clear();
          loadingReset();
          if (loadingEl && loadingEl.parentNode) loadingEl.parentNode.removeChild(loadingEl);
          loadingEl = null;
          delete globalThis.__dshReplyVoice;
          await player.close();
        };
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});

