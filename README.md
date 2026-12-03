# Sox Box

A browser-based CD-deck for playing with sound while it plays: **varispeed, independent pitch, pitch lock, filter, chorus, echo and reverb on any track, live**, plus cue pads, a scrubbing jog lever and one-click 24-bit AIFF capture. The UI is an homage to the Teenage Engineering EP/BC-1 CD player (grey body, red 7-segment displays, spinning disc), and your music folder is the disc: every file is a track, listed on the left LED panel.

![Sox Box](docs/screenshot.png)

## Quick start

```sh
git clone https://github.com/jdawe/sox-box && cd sox-box
./scripts/make-demo-audio.sh          # optional: synthesizes demo tracks (needs ffmpeg)
python3 serve.py --music ./music      # or --music ~/Music
# open http://127.0.0.1:8831
```

Python 3.8+ and a modern browser (Chrome, Edge, Safari, Firefox). No dependencies to install. Optional tools on the server:

| tool | enables |
| --- | --- |
| `ffprobe` | track lengths in the track list |
| `ffmpeg` | 60 s "head clips" so long tracks start instantly while the full file decodes |
| `yt-dlp` | YouTube import: paste a link in the top field, the audio is fetched in the background and put on the disc |

## Optional sample tracks

Nothing is bundled. To ship audio with a deployment, put files in `web/samples/` and list them in `web/samples/samples.json` (`[{"name","url","dur"}]`): they load onto the disc automatically on a static host, and the empty disc shows a "try the sample" row when you run `serve.py`. `web/samples/` is git-ignored so you can't commit audio by accident.

## Using it

- **Tracks:** click a row in the LED list, use ⏮ ⏭, or type a number on the keypad and press ENTER (`T` twice for a time jump, `C` clears). `+ FILES` or drag-and-drop adds local files to the end of the disc. The **top field** takes a YouTube link (imported in the background) or search words: type `kick` and press Enter to put every matching library track on the disc.
- **VARISPEED** (50–150 %) works like tape: speed and pitch move together. **PITCH** adds ±12 semitones on top. **PITCH LOCK** changes speed without changing pitch.
- **Rack:** FILTER (low-pass left of centre, high-pass right), CHORUS + rate, ECHO + time, REVERB + room size, LEVEL. Drag a knob (Shift = fine), scroll on it, double-click to reset. `RESET` restores everything.
- **REV** plays backwards. **LOOP** is a 3-press looper: press once to set the IN point (the audio you hear at that instant), press again to set OUT and loop IN→OUT, press a third time to release and playback carries on from wherever the playhead is. The loop is a live loop region on the track, so varispeed, pitch, pitch lock and all effects still apply to it. Changing or stopping the track also cancels it. The orange **JOG** lever searches forward/back (it springs back to centre).
- **SQUELCH** (button, or `X`) toggles the whole rack off: the pitch shift, filter, chorus, echo and reverb are bypassed (VARISPEED is not part of the rack) and their tails are cut, so you hear the dry track at the current speed. Press again to bring the effects back; the knobs keep their settings.
- **REC** captures exactly what you hear (effects included) to a 24-bit AIFF download.
- **CUE pads 1–5** (keys `1`–`5` too): press an empty pad to set a cue at the playhead; press a set pad to jump to it, instantly, on pointer-down. While paused, holding a pad auditions from the cue and returns on release. `Shift`+press re-sets, `Alt`+press / right-click clears (on touch: tap `C`, then the pad). Cues land on the audio you *hear* at the moment of the press (output latency and the pitch engine's delay are compensated); `,` / `.` trim that ±5 ms; the default trim is −300 ms (cues land slightly before your press, since you press after you hear the moment). Cues are remembered per track in your browser.
- **BPM:** each track's tempo is detected once after it loads (onset envelope + autocorrelation, folded into 76–152 BPM) and the display shows that tempo × the current speed, so it follows VARISPEED and the jog lever live. If it picked half or double time, press `B` to cycle auto → ×2 → ÷2 (remembered per track).
- Keyboard (press `/` for the full legend, shown as a pop-up): `Space` play/pause, `S` stop, `N`/`P` next/previous, `←` `→` seek 5 s, `↑` `↓` varispeed, `[` `]` pitch ∓1 semitone (`\` resets), `K` pitch lock, `E` pitch engine A/B, `X` squelch, `B` BPM ×2/÷2, `V` reverse, `L` looper, `R` record, `1`–`5` cues, `,` `.` cue trim.

## Under the hood

- `web/` is static: Web Audio graph (source → [pitch engine AudioWorklet only when pitch/pitch lock needs it: Signalsmith Stretch by default, SoundTouch as an alternative (`E` switches, `?engine=soundtouch` forces)] → filter → chorus → echo → reverb → level → limiter), no build step.
- `serve.py` serves `web/` and a tiny API (`/lib/tracks`, `/lib/file`, `/lib/head`, `/lib/add`, `/lib/jobs`). Tracks are decoded on demand; the previous/next tracks are pre-decoded so skipping is instant.
- **Custom libraries:** `python3 serve.py --provider my_provider.py` where the file defines a `Provider` class (it runs as code, so only load provider files you trust; see `FolderProvider` in `serve.py` for the interface: `tracks`, `file`, `find_vid`, `after_download`).
- `node test/smoke.mjs [url]` runs a headless-Chrome smoke test (needs Node 22+ and Chrome; set `CHROME=` if it is not at the macOS default path).

## Hosting it as a static site (demo)

`web/` is a plain static site: all audio processing runs in the visitor's browser, so you can deploy it to any static host and people add tracks with `+ FILES` or drag-and-drop. Without `serve.py` the library search and YouTube field hide themselves. Example (Cloudflare Pages): `npx wrangler pages deploy web --project-name sox-box`. `web/_headers` marks the deployment `noindex`; remove it if you want it indexed. It needs HTTPS (all of these hosts provide it) for the pitch engine.

## Notes and limits

- The pitch/tempo engine uses an AudioWorklet, which browsers only allow on **HTTPS or localhost**. Over plain `http://<lan-ip>` the deck falls back to a basic mode (pitch is tied to speed, no pitch lock). For remote access use HTTPS, e.g. `tailscale serve --https=443 http://127.0.0.1:8831`.
- **Security:** by default the server listens on `127.0.0.1` only. `--host 0.0.0.0` (or `DECK_HOST`) lets anyone who can reach the port read your library and queue YouTube downloads. Put it behind a VPN/tailnet or a reverse proxy with auth if you expose it.
- Symlinks inside the music folder are followed, so they can expose their targets.
- YouTube downloading is your responsibility: only fetch audio you have the right to use.
- Recordings and decoded audio live in memory; very long sessions or 25-minute tracks need a few hundred MB.

## License

MIT for this project's code (`LICENSE`). `web/vendor/` is Signalsmith Stretch (MIT) and SoundTouchJS (MPL-2.0), see `NOTICE.md`. Not affiliated with teenage engineering.
