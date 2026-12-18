# -*- coding: utf-8 -*-
"""dsh-reply-voice Citlali GPT-SoVITS v2 synthesizer on GPU.

Loads the model once, then serves POST /tts -> audio/wav from memory.
No wav files are written to disk. Started and stopped by the plugin host.
"""
import os
import sys
import io
import json
import time
import threading
import re

# GPU inference. Do not hide CUDA from this process.

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "GPT-SoVITS")
CFG = os.path.join(HERE, "tts_infer_citlali_gpu.yaml")
REF = os.path.join(HERE, "reference", "citlali.wav")
REF_TEXT = "常年在外旅行的人,一定懂得不要逞强的道理,是吧。有求于我的话,尽管开口好了。"
GPT_W = os.path.join(ROOT, "GPT_weights_v2", "citlali-e15.ckpt")
SOVITS_W = os.path.join(ROOT, "SoVITS_weights_v2", "citlali_e20_s480.pth")
MAX_CHARS = 200

os.chdir(ROOT)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "GPT_SoVITS"))

state = {"ready": False, "error": None, "device": None, "is_half": None, "pronunciation_fix": False,
         "load_seconds": None, "requests": 0}
pipe = None
lock = threading.Lock()


def fix_pronunciation():
    try:
        from text.g2pw.g2pw import pp_dict
        pp_dict["茜特菈莉"] = ["xi1", "te4", "la1", "li4"]
        pp_dict["茜"] = ["xi1"]
        return True
    except Exception as e:
        sys.stderr.write("pronunciation fix failed: %r\n" % (e,))
        return False


def load():
    global pipe
    t0 = time.time()
    try:
        import torch
        from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config
        cfg = TTS_Config(CFG)
        pipe = TTS(cfg)
        state["pronunciation_fix"] = fix_pronunciation()
        dev = str(getattr(pipe.configs, "device", "?"))
        state["device"] = dev
        state["is_half"] = bool(getattr(pipe.configs, "is_half", False))
        state["cuda_visible"] = torch.cuda.is_available()
        state["load_seconds"] = round(time.time() - t0, 2)
        if "cuda" not in dev:
            state["error"] = "model not on cuda: " + dev
            return
        state["ready"] = True
        sys.stderr.write("[cpu-synth] ready device=%s half=%s load=%ss\n" % (dev, state["is_half"], state["load_seconds"]))
    except Exception as e:
        state["error"] = repr(e)
        import traceback
        traceback.print_exc()


def synth(text):
    import soundfile as sf
    req = dict(text=text, text_lang="zh", prompt_lang="zh",
               top_k=10, top_p=0.5, temperature=0.4,
               speed_factor=1.0, text_split_method="cut5",
               ref_audio_path=REF, prompt_text=REF_TEXT,
               parallel_infer=False, seed=42)
    with lock:
        del _stages[:]
        sr, audio = next(pipe.run(req))
        stages = list(_stages)
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    total = None
    if stages:
        total = {k: round(sum(st[k] for st in stages), 3) for k in STAGE_KEYS}
    return buf.getvalue(), sr, len(audio) / float(sr), {"segments": len(stages), "total": total, "per_segment": stages}


PROTO = sys.stdout.buffer
# Library prints must not corrupt the protocol stream.
sys.stdout = sys.stderr

# GPT-SoVITS prints one tab-separated stage tuple per synthesis (TTS.py run()):
#   t1-t0  reference audio + prompt text processing (0 once the reference is cached)
#   t2-t1  target text preprocessing (split, phones, BERT features, batching)
#   t_34   per-batch setup + semantic token prediction (GPT / T2S)
#   t_45   SoVITS audio decoding
STAGE_RE = re.compile(r"(\d+\.\d+)\t(\d+\.\d+)\t(\d+\.\d+)\t(\d+\.\d+)")
STAGE_KEYS = ("ref_prompt_s", "text_s", "semantic_s", "decode_s")
_stages = []


class _StageTee(object):
    def __init__(self, inner):
        self._inner = inner

    def write(self, text):
        try:
            for m in STAGE_RE.finditer(text):
                _stages.append(dict(zip(STAGE_KEYS, (float(x) for x in m.groups()))))
        except Exception:
            pass
        return self._inner.write(text)

    def flush(self):
        return self._inner.flush()

    def __getattr__(self, name):
        return getattr(self._inner, name)


sys.stderr = _StageTee(sys.stderr)
sys.stdout = sys.stderr  # route library prints through the stage capture


def send(header, payload=b""):
    header = dict(header)
    header["bytes"] = len(payload)
    PROTO.write((json.dumps(header, ensure_ascii=False) + "\n").encode("utf-8"))
    if payload:
        PROTO.write(payload)
    PROTO.flush()


def runtime_info():
    info = {}
    try:
        import torch
        info["torch_threads"] = torch.get_num_threads()
        info["torch_interop_threads"] = torch.get_num_interop_threads()
    except Exception:
        pass
    info["cpu_count"] = os.cpu_count()
    try:
        import psutil
        mi = psutil.virtual_memory()
        info["ram_available_mb"] = int(mi.available / 1048576)
        info["ram_total_mb"] = int(mi.total / 1048576)
        info["worker_rss_mb"] = int(psutil.Process().memory_info().rss / 1048576)
    except Exception:
        pass
    return info


def health():
    info = dict(state)
    info.update(runtime_info())
    info.update({"pid": os.getpid(), "python": sys.executable,
                 "gpt_weights": GPT_W, "sovits_weights": SOVITS_W,
                 "ref_audio": REF, "config": CFG,
                 "cuda_visible": state.get("cuda_visible"),
                 "cuda_visible_devices": os.environ.get("CUDA_VISIBLE_DEVICES")})
    return info


def main():
    threading.Thread(target=load, daemon=True).start()
    sys.stderr.write("[cpu-synth] stdio worker started pid=%d\n" % os.getpid())
    sys.stderr.flush()
    stdin = sys.stdin.buffer
    while True:
        line = stdin.readline()
        if not line:
            break  # parent closed stdin -> exit
        try:
            msg = json.loads(line.decode("utf-8"))
        except Exception:
            continue
        rid = msg.get("id")
        cmd = msg.get("cmd") or "tts"
        if cmd == "health":
            send({"id": rid, "ok": True, "health": health()})
            continue
        text = str(msg.get("text") or "").strip()
        if not text:
            send({"id": rid, "ok": False, "error": "empty-text"})
            continue
        if not state["ready"]:
            # Wait for loading to finish, bounded.
            deadline = time.time() + 180
            while not state["ready"] and state["error"] is None and time.time() < deadline:
                time.sleep(0.2)
        if not state["ready"]:
            send({"id": rid, "ok": False, "error": "not-ready", "detail": state["error"]})
            continue
        if len(text) > MAX_CHARS:
            text = text[:MAX_CHARS]
        t0 = time.time()
        try:
            wav, sr, seconds, stages = synth(text)
        except Exception as e:
            send({"id": rid, "ok": False, "error": "synth-failed", "detail": repr(e)})
            continue
        state["requests"] += 1
        cost = round(time.time() - t0, 2)
        sys.stderr.write("[cpu-synth] synth chars=%d audio=%.2fs cost=%.2fs stages=%s\n" % (
            len(text), seconds, cost, json.dumps(stages["total"])))
        sys.stderr.flush()
        send({"id": rid, "ok": True, "sample_rate": sr, "audio_seconds": round(seconds, 2),
              "synth_seconds": cost, "chars": len(text), "stages": stages,
              "request_index": state["requests"]}, wav)
    os._exit(0)


if __name__ == "__main__":
    main()
