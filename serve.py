#!/usr/bin/env python3
"""Sox Box server: static web UI + a small library/download API. Python 3.8+, standard library only.

  python3 serve.py --music ~/Music            # http://127.0.0.1:8831
  DECK_HOST=0.0.0.0 python3 serve.py          # expose on your network (see README security note)

Optional tools: ffprobe (track lengths), ffmpeg (60 s head clips for instant starts), yt-dlp (YouTube import).

API
  GET  /lib/tracks[?all=1]   library as JSON: [{id,title,kind,project,created_at,dur}]
  GET  /lib/tracks?q=WORDS   search (all words must match title/project/kind); ?ids=a,b fetches specific tracks
  GET  /lib/file?id=ID       the audio file
  GET  /lib/head?id=ID       first 60 s of the file (needs ffmpeg), for fast starts
  POST /lib/add {"url":...}  queue a YouTube audio download (needs yt-dlp)
  GET  /lib/jobs             download job status

A different library can be plugged in with --provider FILE.py (or DECK_PROVIDER): the file must define a
class Provider with tracks(show_all), file(track_id), find_vid(video_id) -> track dict or None,
after_download(path, title, uploader, url) -> new track id, and a download_dir attribute. See FolderProvider below for the reference implementation.
"""
import argparse, hashlib, importlib.util, json, mimetypes, os, queue, re, shutil, subprocess, sys, tempfile, threading, time, urllib.parse, uuid
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(ROOT, "web")
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus", ".aif", ".aiff"}
EXTRA_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
ENV = {**os.environ, "PATH": os.environ.get("PATH", "") + ":" + EXTRA_PATH}
FFPROBE = shutil.which("ffprobe", path=ENV["PATH"])
FFMPEG = shutil.which("ffmpeg", path=ENV["PATH"])
YTDLP = shutil.which("yt-dlp", path=ENV["PATH"])
HEADS = os.path.join(tempfile.gettempdir(), "sox-box-heads")
HEAD_SECONDS = 60  # head clip length; long enough for the full decode to land before the clip runs out
YT_FORMAT = os.environ.get("DECK_YT_FORMAT", "wav")
YT_RE = re.compile(r"^https?://((www|m|music)\.)?(youtube\.com|youtu\.be)/\S+$")


def vid_of(url):  # canonical YouTube video id, ignoring tracking params
    m = re.search(r"(?:youtu\.be/|[?&]v=)([A-Za-z0-9_-]{11})", url or "")
    return m.group(1) if m else None


def probe_duration(path):
    if not FFPROBE: return 0.0
    try:
        out = subprocess.run([FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                             capture_output=True, text=True, timeout=15, env=ENV).stdout.strip()
        return float(out or 0)
    except Exception:
        return 0.0


class FolderProvider:
    """Library = every audio file under a folder. Track id = hash of its relative path."""

    def __init__(self, music_dir, download_dir=None):
        self.root = os.path.abspath(os.path.expanduser(music_dir))
        self.download_dir = os.path.abspath(os.path.expanduser(download_dir)) if download_dir else os.path.join(self.root, "YouTube")
        self._files, self._dur, self._extra, self._lock = {}, {}, {}, threading.Lock()

    def _id_for(self, path):
        rel = os.path.relpath(path, self.root) if os.path.abspath(path).startswith(self.root + os.sep) else os.path.abspath(path)
        return hashlib.sha1(rel.encode()).hexdigest()[:12]

    def _scan(self):
        found = []
        for base, dirs, names in os.walk(self.root):
            dirs.sort()
            for n in sorted(names):
                if os.path.splitext(n)[1].lower() in AUDIO_EXT and not n.startswith("."):
                    found.append(os.path.join(base, n))
        files = {self._id_for(p): p for p in found}
        with self._lock: self._files = {**self._extra, **files}
        return files

    def _warm(self):  # durations in the background so listing never blocks on ffprobe
        for tid, p in list(self._scan().items()):
            key = (tid, os.path.getmtime(p))
            if key not in self._dur: self._dur[key] = probe_duration(p)

    def tracks(self, show_all=False):
        files = self._scan(); out = []
        for tid, p in files.items():
            rel = os.path.relpath(p, self.root) if p.startswith(self.root + os.sep) else os.path.basename(p); d = os.path.dirname(rel)
            out.append({"id": tid, "title": os.path.splitext(os.path.basename(p))[0], "kind": "file", "project": d or None,
                        "created_at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(os.path.getmtime(p))),
                        "dur": self._dur.get((tid, os.path.getmtime(p)), 0.0), "_path": rel})
        out.sort(key=lambda r: r["_path"].lower())
        for r in out: r.pop("_path")
        threading.Thread(target=self._warm, daemon=True).start()
        return out

    def file(self, tid):
        with self._lock: p = self._files.get(tid)
        return p if p and os.path.isfile(p) else (self._scan().get(tid))

    def find_vid(self, vid):  # already-downloaded YouTube audio -> track dict, else None
        for tid, p in self._scan().items():
            if f"[{vid}]" in os.path.basename(p):
                return {"id": tid, "title": os.path.splitext(os.path.basename(p))[0], "dur": probe_duration(p)}
        return None

    def after_download(self, path, title, uploader, url):  # returns the new track id
        tid = self._id_for(path)
        if not os.path.abspath(path).startswith(self.root + os.sep): self._extra[tid] = path
        return tid


def load_provider(args):
    spec_path = args.provider or os.environ.get("DECK_PROVIDER")
    if spec_path:
        spec = importlib.util.spec_from_file_location("deck_provider", spec_path)
        mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
        return mod.Provider()
    return FolderProvider(args.music, args.downloads)


PROVIDER = None
BIND_HOST = "127.0.0.1"
LOOPBACK_NAMES = {"localhost", "127.0.0.1", "[::1]", "::1"}

# ---- background YouTube jobs: one FIFO worker, survives page reloads ----
JOBS, JOBQ = {}, queue.Queue()


def _run(*cmd, timeout):
    return subprocess.run(list(cmd), capture_output=True, text=True, timeout=timeout, env=ENV)


def do_job(j):
    try:
        j["status"] = "reading info"
        info = _run(YTDLP, "--no-playlist", "--print", "%(title)s\t%(uploader)s\t%(id)s", "--", j["url"], timeout=60)
        parts = (info.stdout.strip().splitlines() or [""])[0].split("\t")
        if info.returncode or len(parts) < 3:
            raise RuntimeError((info.stderr.strip().splitlines() or ["could not read video info"])[-1][:160])
        title, uploader, vid = parts[0], parts[1], parts[2]; j["title"] = title
        dl = PROVIDER.download_dir; os.makedirs(dl, exist_ok=True)
        j["status"] = "downloading audio"
        r = _run(YTDLP, "--no-playlist", "-x", "--audio-format", YT_FORMAT, "--no-simulate", "--print", "after_move:filepath",
                 "-o", os.path.join(dl, "%(title)s [%(id)s].%(ext)s"), "--", j["url"], timeout=900)
        path = (r.stdout.strip().splitlines() or [""])[-1]
        if r.returncode or not os.path.isfile(path):
            raise RuntimeError((r.stderr.strip().splitlines() or ["download failed"])[-1][:160])
        if j.get("dry"): j["status"] = "done (dry run, not added)"; j["state"] = "done"; return
        j["status"] = "adding to library"
        tid = PROVIDER.after_download(path, title, uploader, j["url"])
        src = PROVIDER.file(tid) or path
        j["track"] = {"id": tid, "title": title, "dur": probe_duration(src)}
        if FFMPEG:
            try: make_head(tid, src)  # pre-cut the head clip so the first play is instant
            except Exception: pass
        j["status"] = "added"; j["state"] = "done"
    except Exception as e:
        j["state"] = "error"; j["status"] = str(e)[:200]
    finally:
        j["t1"] = time.time()


def worker():
    while True:
        j = JOBQ.get(); j["state"] = "running"; do_job(j); JOBQ.task_done()


def recent_jobs():
    for k in [k for k, v in JOBS.items() if v.get("t1") and time.time() - v["t1"] > 3600]: JOBS.pop(k, None)
    return sorted(JOBS.values(), key=lambda v: v["t0"])[-20:]


def make_head(tid, src):
    os.makedirs(HEADS, exist_ok=True)
    out = os.path.join(HEADS, f"{tid}-{HEAD_SECONDS}s{os.path.splitext(src)[1].lower()}")  # length in the name: old clips are not reused
    if not os.path.isfile(out) or os.path.getmtime(out) < os.path.getmtime(src):
        tmp = out + ".tmp" + os.path.splitext(src)[1].lower()
        subprocess.run([FFMPEG, "-v", "error", "-y", "-i", src, "-t", str(HEAD_SECONDS), "-c", "copy", tmp], timeout=30, env=ENV)
        if os.path.isfile(tmp): os.replace(tmp, out)
    return out if os.path.isfile(out) else None


class H(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=WEB, **k)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store"); super().end_headers()

    def log_message(self, *a): pass

    def _json(self, obj, code=200):
        b = json.dumps(obj).encode(); self.send_response(code)
        self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)

    def _send_file(self, path):
        size = os.path.getsize(path); self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(path)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(size)); self.end_headers()
        with open(path, "rb") as f:
            while True:
                d = f.read(65536)
                if not d: break
                self.wfile.write(d)

    def _host_ok(self):  # DNS-rebinding guard: when bound to loopback, only accept loopback Host names
        if BIND_HOST not in ("127.0.0.1", "localhost", "::1"): return True
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0] if not (self.headers.get("Host") or "").startswith("[") else (self.headers.get("Host") or "").split("]")[0] + "]"
        return host in LOOPBACK_NAMES

    def do_GET(self):
        if not self._host_ok(): return self.send_error(403)
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query, keep_blank_values=True)
        if u.path == "/lib/tracks":
            feats = {"youtube": bool(YTDLP), "heads": bool(FFMPEG)}
            if "ids" in q:  # only these tracks (the deck restores its session this way)
                want = {i for i in q["ids"][0].split(",") if i}
                return self._json({"tracks": [t for t in PROVIDER.tracks(True) if t["id"] in want] if want else [], "features": feats})
            if "q" in q:  # library search: every word must appear in the title, project or kind
                words = q["q"][0].lower().split()
                hits = [t for t in PROVIDER.tracks("all" in q) if words and all(w in f'{t["title"]} {t.get("project") or ""} {t.get("kind") or ""}'.lower() for w in words)]
                lim = min(int((q.get("limit") or ["40"])[0] or 40), 200)
                return self._json({"tracks": hits[:lim], "total": len(hits), "features": feats})
            return self._json({"tracks": PROVIDER.tracks("all" in q), "features": feats})
        if u.path == "/lib/jobs": return self._json({"jobs": recent_jobs()})
        if u.path in ("/lib/file", "/lib/head"):
            p = PROVIDER.file(q.get("id", [""])[0])
            if not p: return self.send_error(404)
            if u.path == "/lib/head":
                if not FFMPEG: return self.send_error(404)
                try: p = make_head(q["id"][0], p)
                except Exception: p = None
                if not p: return self.send_error(404)
            return self._send_file(p)
        super().do_GET()

    def do_POST(self):
        if not self._host_ok(): return self.send_error(403)
        u = urllib.parse.urlparse(self.path); org = self.headers.get("Origin")
        if u.path != "/lib/add" or (org and urllib.parse.urlparse(org).netloc != self.headers.get("Host")) \
                or "application/json" not in (self.headers.get("Content-Type") or ""):
            return self.send_error(403)  # same-origin JSON only
        if not YTDLP: return self._json({"error": "yt-dlp is not installed on the server"})
        try: body = json.loads(self.rfile.read(max(0, min(int(self.headers.get("Content-Length", 0)), 4096))) or b"{}")
        except Exception: return self._json({"error": "bad request"})
        url = str(body.get("url", "")).strip()
        if not YT_RE.match(url): return self._json({"error": "not a YouTube link"})
        vid = vid_of(url)
        if not vid: return self._json({"error": "could not read the video id"})
        for j in JOBS.values():
            if vid_of(j["url"]) != vid: continue
            if j.get("track"): return self._json({"existing": j["track"]})  # downloaded earlier this run: just put it on the disc
            if j.get("state") in ("queued", "running"): return self._json({"error": "already queued"})
        existing = PROVIDER.find_vid(vid)
        if existing: return self._json({"existing": existing})
        j = {"id": uuid.uuid4().hex[:8], "url": url, "state": "queued", "status": "queued", "title": "", "t0": time.time(), "dry": bool(body.get("dry"))}
        JOBS[j["id"]] = j; JOBQ.put(j); self._json({"job": j["id"]})


def main():
    global PROVIDER, BIND_HOST
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--music", default=os.environ.get("DECK_MUSIC_DIR", os.path.join(ROOT, "music")), help="folder of audio files (default ./music)")
    ap.add_argument("--downloads", default=os.environ.get("DECK_DOWNLOAD_DIR"), help="where YouTube imports go (default <music>/YouTube)")
    ap.add_argument("--provider", help="python file defining a custom library Provider")
    ap.add_argument("--host", default=os.environ.get("DECK_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("DECK_PORT", "8831")))
    a = ap.parse_args()
    BIND_HOST = a.host
    PROVIDER = load_provider(a)
    threading.Thread(target=worker, daemon=True).start()
    print(f"Sox Box on http://{a.host}:{a.port}  (library: {getattr(PROVIDER, 'root', 'custom provider')})", flush=True)
    ThreadingHTTPServer((a.host, a.port), H).serve_forever()


if __name__ == "__main__":
    main()
