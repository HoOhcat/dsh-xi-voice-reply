/**
 * Host half of dsh-reply-voice.
 * Serves the browser client on 127.0.0.1:19880 and synthesizes with a plugin-managed
 * Python process running Citlali GPT-SoVITS v2 on GPU over stdio.
 * Audio is kept in memory only; nothing is written to disk.
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'reply-voice'
export const inject = []

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')

function dshHome() {
  const fromEnv = process.env.DSH_HOME && process.env.DSH_HOME.trim()
  return fromEnv || path.join(os.homedir(), '.dsh')
}

function runtimeDir() {
  return path.join(dshHome(), 'reply-voice-runtime')
}

function resolvePython(configured) {
  if (configured) return configured
  const runtime = runtimeDir()
  const marker = path.join(runtime, 'runtime.json')
  if (fs.existsSync(marker)) {
    try {
      const data = JSON.parse(fs.readFileSync(marker, 'utf8'))
      if (data && typeof data.python === 'string' && data.python.trim()) return data.python.trim()
    } catch {}
  }
  const portable = path.join(runtime, 'python', 'python.exe')
  if (fs.existsSync(portable)) return portable
  return portable
}

const MAX_CACHED = 16
const CACHE_TTL_MS = 5 * 60 * 1000
const CLIENT_PORT = 19880

export function apply(ctx, config = {}) {
  const conf = {
    python: resolvePython(typeof config.python === 'string' ? config.python : ''),
  }

  const port = CLIENT_PORT
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child
  let stopping = false
  let restarts = 0

  let nextId = 1
  const pending = new Map()
  let inbuf = Buffer.alloc(0)
  let expecting = null // { header, bytes }

  function onStdout(chunk) {
    inbuf = Buffer.concat([inbuf, chunk])
    for (;;) {
      if (expecting) {
        if (inbuf.length < expecting.bytes) return
        const payload = inbuf.subarray(0, expecting.bytes)
        inbuf = inbuf.subarray(expecting.bytes)
        const h = expecting.header
        expecting = null
        const p = pending.get(h.id)
        if (p) { pending.delete(h.id); clearTimeout(p.timer); p.resolve({ header: h, wav: Buffer.from(payload) }) }
        continue
      }
      const nl = inbuf.indexOf(10)
      if (nl < 0) return
      const line = inbuf.subarray(0, nl).toString('utf8')
      inbuf = inbuf.subarray(nl + 1)
      let h
      try { h = JSON.parse(line) } catch { continue }
      const bytes = Number(h.bytes) || 0
      if (bytes > 0) { expecting = { header: h, bytes }; continue }
      const p = pending.get(h.id)
      if (p) { pending.delete(h.id); clearTimeout(p.timer); p.resolve({ header: h, wav: Buffer.alloc(0) }) }
    }
  }

  function callWorker(msg, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!child || !child.stdin.writable) { reject(new Error('cpu synthesizer not running')); return }
      const id = nextId++
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('cpu synthesizer timeout')) }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ ...msg, id }) + '\n')
    })
  }

  function failAll(reason) {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)) }
    pending.clear()
    inbuf = Buffer.alloc(0)
    expecting = null
  }

  function startWorker() {
    if (stopping) return
    const script = path.join(PLUGIN_DIR, 'cpu', 'cpu_synth.py')
    child = spawn(conf.python, ['-u', script], {
      cwd: path.join(PLUGIN_DIR, 'cpu', 'GPT-SoVITS'),
      env: (() => { const e = { ...process.env, REPLY_VOICE_WATCH_STDIN: '1', PYTHONIOENCODING: 'utf-8' }; delete e.CUDA_VISIBLE_DEVICES; const nltk = path.join(runtimeDir(), 'nltk_data'); if (fs.existsSync(nltk)) e.NLTK_DATA = nltk; return e })(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const pid = child.pid
    console.log('[reply-voice] CPU synthesizer started pid=' + pid + ' python=' + conf.python)
    child.stdout.on('data', onStdout)
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8').trim()
      if (s) console.log('[reply-voice][cpu] ' + s.split('\n').slice(-3).join(' | '))
    })
    child.on('exit', (code, signal) => {
      console.log('[reply-voice] CPU synthesizer exited code=' + code + ' signal=' + signal)
      child = undefined
      failAll('cpu synthesizer exited')
      if (!stopping && restarts < 3) {
        restarts += 1
        setTimeout(startWorker, 3000)
      }
    })
    child.on('error', (e) => console.error('[reply-voice] CPU synthesizer failed to start', e))
  }

  // Synthesis timing monitor: in-memory only, bounded, nothing written to disk.
  const TIMING_HISTORY = 100
  /** @type {any[]} */
  const timings = []
  let timingSeq = 0
  let ttsOutstanding = 0
  function recordTiming(entry) {
    timings.push(entry)
    while (timings.length > TIMING_HISTORY) timings.shift()
  }
  function timingSummary() {
    const ok = timings.filter((t) => t.ok)
    if (!ok.length) return { count: 0 }
    const avg = (arr, f) => arr.length ? Math.round(arr.reduce((a, t) => a + (f(t) || 0), 0) / arr.length * 100) / 100 : null
    const later = ok.filter((t) => !t.first_after_load)
    return {
      count: ok.length,
      failed: timings.length - ok.length,
      avg_host_ms: avg(ok, (t) => t.host_ms),
      avg_worker_s: avg(ok, (t) => t.worker_synth_s),
      avg_rtf: avg(ok, (t) => t.rtf),
      later_count: later.length,
      later_avg_worker_s: avg(later, (t) => t.worker_synth_s),
      later_avg_host_ms: avg(later, (t) => t.host_ms),
      later_avg_rtf: avg(later, (t) => t.rtf),
    }
  }

  /** @type {Map<string, { wav: Buffer, at: number }>} */
  const cache = new Map()
  function sweep() {
    const now = Date.now()
    for (const [k, v] of cache) if (now - v.at > CACHE_TTL_MS) cache.delete(k)
    while (cache.size > MAX_CACHED) {
      const first = cache.keys().next().value
      cache.delete(first)
    }
  }

  async function cpuHealth() {
    try {
      const { header } = await callWorker({ cmd: 'health' }, 5000)
      return header.health || { ready: false }
    } catch (e) {
      return { ready: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  /** @type {import('node:http').Server | undefined} */
  let server
  const started = new Promise((resolve, reject) => {
    server = http.createServer(async (req, res) => {
      const origin = req.headers.origin || '*'
      const cors = { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' }
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1:' + port)

        if (req.method === 'GET' && url.pathname === '/health') {
          const h = await cpuHealth()
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, engine: 'citlali-cpu', worker_pid: child ? child.pid : null, cached: cache.size, cpu: h, timing_summary: timingSummary(), timings: timings.slice(-20) }))
          return
        }

        if (req.method === 'GET' && url.pathname === '/timings') {
          const h = await cpuHealth()
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            engine: 'citlali-cpu',
            stage_legend: {
              ref_prompt_s: 't1-t0 reference audio + prompt text processing (0 once cached)',
              text_s: 't2-t1 target text preprocessing (split, phones, BERT, batching)',
              semantic_s: 't_34 per-batch setup + semantic token prediction (GPT/T2S)',
              decode_s: 't_45 SoVITS audio decoding',
            },
            runtime: { torch_threads: h.torch_threads, torch_interop_threads: h.torch_interop_threads, cpu_count: h.cpu_count, ram_available_mb: h.ram_available_mb, ram_total_mb: h.ram_total_mb, worker_rss_mb: h.worker_rss_mb, load_seconds: h.load_seconds, device: h.device },
            summary: timingSummary(),
            timings,
          }))
          return
        }

        if (req.method === 'GET' && url.pathname === '/config') {
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, engine: 'citlali-cpu', transport: 'stdio' }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/tts') {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          let payload
          try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { payload = {} }
          const text = typeof payload.text === 'string' ? payload.text : ''
          const t0 = Date.now()
          const ahead = ttsOutstanding
          ttsOutstanding += 1
          let reply
          try {
            reply = await callWorker({ cmd: 'tts', text }, 240000)
          } catch (e) {
            ttsOutstanding -= 1
            recordTiming({ seq: ++timingSeq, at: new Date().toISOString(), ok: false, chars: text.length, host_ms: Date.now() - t0, queued_ahead: ahead, error: e instanceof Error ? e.message : String(e) })
            throw e
          }
          ttsOutstanding -= 1
          if (!reply.header.ok) {
            recordTiming({ seq: ++timingSeq, at: new Date().toISOString(), ok: false, chars: text.length, host_ms: Date.now() - t0, queued_ahead: ahead, error: reply.header.error || 'cpu-synth-failed' })
            res.writeHead(502, { ...cors, 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ audio_url: null, error: 'cpu-synth-failed', detail: reply.header }))
            return
          }
          const wav = reply.wav
          const id = randomUUID()
          sweep()
          cache.set(id, { wav, at: Date.now() })
          sweep()
          const ms = Date.now() - t0
          const hd = reply.header
          const workerS = typeof hd.synth_seconds === 'number' ? hd.synth_seconds : null
          const audioS = typeof hd.audio_seconds === 'number' ? hd.audio_seconds : null
          const stages = hd.stages && hd.stages.total ? hd.stages.total : null
          const timing = {
            seq: ++timingSeq,
            at: new Date().toISOString(),
            ok: true,
            chars: text.length,
            audio_seconds: audioS,
            worker_synth_s: workerS,
            host_ms: ms,
            // host time not accounted for by the worker's own synth timer: queueing behind
            // another request, waiting for model load, stdio transfer.
            host_overhead_ms: workerS === null ? null : Math.round(ms - workerS * 1000),
            queued_ahead: ahead,
            rtf: workerS !== null && audioS ? Math.round(workerS / audioS * 100) / 100 : null,
            stages,
            stage_segments: hd.stages ? hd.stages.segments : null,
            worker_request_index: typeof hd.request_index === 'number' ? hd.request_index : null,
            first_after_load: hd.request_index === 1,
            preview: text.slice(0, 30),
          }
          recordTiming(timing)
          console.log('[reply-voice] cpu synth chars=' + text.length + ' bytes=' + wav.length + ' ms=' + ms
            + ' worker=' + workerS + 's audio=' + audioS + 's rtf=' + timing.rtf
            + ' overhead=' + timing.host_overhead_ms + 'ms ahead=' + ahead
            + ' stages=' + JSON.stringify(stages))
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            audio_url: '/audio/' + id + '.wav', engine: 'citlali-cpu', synth_ms: ms,
            chars: timing.chars, audio_seconds: audioS, worker_synth_s: workerS,
            host_overhead_ms: timing.host_overhead_ms, queued_ahead: ahead, rtf: timing.rtf,
            stages, first_after_load: timing.first_after_load, seq: timing.seq,
          }))
          return
        }

        if (req.method === 'GET' && url.pathname.startsWith('/audio/')) {
          const id = url.pathname.slice('/audio/'.length).replace(/\.wav$/, '')
          sweep()
          const item = cache.get(id)
          if (!item) {
            res.writeHead(404, { ...cors, 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'audio-not-found' }))
            return
          }
          res.writeHead(200, { ...cors, 'Content-Type': 'audio/wav', 'Content-Length': String(item.wav.length) })
          res.end(item.wav)
          return
        }

        res.writeHead(404, { ...cors, 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'not-found' }))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        res.writeHead(502, { ...cors, 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ audio_url: null, error: 'synth-failed', message }))
      }
    })
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      console.log('[reply-voice] client endpoint on http://127.0.0.1:' + port + ' -> Citlali CPU synthesizer (stdio worker)')
      resolve(undefined)
    })
  })

  startWorker()

  ctx.effect(() => {
    void started.catch((error) => console.error('[reply-voice] endpoint failed to start', error))
    return () => new Promise((resolve) => {
      stopping = true
      cache.clear()
      const c = child
      if (c) {
        try { c.stdin.end() } catch {}
        try { c.kill() } catch {}
      }
      if (!server) { resolve(); return }
      server.close(() => resolve())
    })
  })
}

export default apply
