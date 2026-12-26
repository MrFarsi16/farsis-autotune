# Farsi's Auto-Tune

**Farsi's Auto-Tune** is a local, browser-accessible automatic pitch-correction studio built with Python signal processing on the backend and a lightweight web interface on the frontend. It lets you record vocals directly from your microphone (or upload an existing audio clip), watch your live input and target notes on a scrolling pitch tracker while recording, automatically detect your musical key, tweak retune speed and correction strength, loop the tuned playback in real time, and export the final result as a 16-bit stereo WAV file.

---

## Why I Built This Project

I built this project out of genuine curiosity about how **auto-pitch** works under the hood—and out of my passion for music, especially **rap music**, where pitch correction is used constantly. To be precise about terminology, *"Auto-Tune"* is actually a trademarked brand name created by Antares Audio Technologies, whereas the underlying technology is automatic pitch correction (or *auto-pitch*). Because it became so ubiquitous in hip-hop, trap, melodic rap, and cloud rap—not just to fix slightly off-key vocals, but as an expressive vocal instrument in its own right—most people simply call the entire effect "autotune."

Whenever I listened to modern rap vocals lock sharply onto a melody or glide effortlessly from one scale degree to the next, I wanted to understand what was actually happening to the sound wave. How does a computer figure out what musical note a human voice is singing? Why doesn't it get confused by breaths or sharp "s" sounds? How does it decide which note to snap to without glitching or nervously bouncing back and forth? And how can it change the pitch of a voice without speeding up or slowing down the recording?

To really understand all of that instead of treating commercial plugins like a black box, I decided to build my own auto-pitch tool from the ground up. I developed this project with AI assistance—mostly on the **HTML web page, CSS styling, and JavaScript frontend (`web/`)**—while the **Python backend and signal-processing files (`autotune_engine.py`, `scales.py`, and `server.py`)** were made by me.

---

## High-Level Architecture

The project is split cleanly into two layers: a **Python DSP and HTTP backend** that performs all music theory, pitch analysis, note stabilization, and audio resynthesis, and a **minimal web frontend** that handles microphone capture, visual feedback, playback, and WAV export.

```text
farsis-autotune/
├── server.py             # Multithreaded Python HTTP server & JSON/WAV API
├── autotune_engine.py    # Pitch detection, Auto Key, stabilization & TD-PSOLA synthesis
├── scales.py             # Key/scale definitions & default parameters
├── requirements.txt      # Python dependencies
└── web/
    ├── index.html        # Minimal web interface layout
    ├── styles.css        # Dark studio styling
    └── app.js            # Mic capture, live pitch display, playback & API bridge
```

When you record a vocal take or upload an audio file in the browser, the frontend encodes the audio as a mono 16-bit PCM WAV payload and sends it to the Python server over `POST /api/process`. The Python engine analyzes the recording once, caches the vocal decomposition in memory, computes the stabilized target pitch curve, resynthesizes the tuned vocal as a 16-bit stereo WAV, and returns both the audio URL and time-aligned pitch telemetry (`Input` and `Output` curves). Whenever you adjust **Retune Speed**, **Correction Amount**, **Key**, or **Scale**, the server reuses the cached analysis and re-synthesizes only the modified pitch contour in roughly a tenth of a second, hot-swapping the looping audio at your current playback position.

---

## How the Auto-Pitch Pipeline Works

Every recorded or uploaded vocal passes through a structured, multi-stage digital signal processing pipeline inside `autotune_engine.py`. Each stage solves a specific acoustic or musical problem encountered with real human singing.

### 1. Input Conditioning and Auto-Normalization

Raw microphone recordings almost always contain artifacts that confuse pitch trackers: DC offset, low-frequency desk vibrations, air-conditioning rumble, plosive bursts, and inconsistent recording volumes. Before any pitch estimation happens, the engine prepares the audio in three steps:

1. **Mono floating-point conversion:** Incoming audio is read as 64-bit floating-point samples via `soundfile` and `numpy`, and stereo uploads are averaged to mono for a coherent pitch-detection phase reference.
2. **Zero-phase high-pass filtering:** A 4th-order Butterworth high-pass filter at `75 Hz` (`scipy.signal.sosfiltfilt`) runs forward and backward to remove rumble and DC offset with zero phase distortion.
3. **Automatic level normalization:** If peak amplitude lies between `0.003` and `0.84`, the engine scales the recording smoothly toward `0.84` (`-1.5 dBFS`, capped at `10×` gain) so quiet microphones track pitch reliably.

### 2. Viterbi Pitch Detection and Breath Rejection

Estimating the fundamental frequency ($F_0$) of a human voice is much harder than measuring a pure sine wave. Human vocals contain rich harmonic overtones, rapid transitions between voiced vowels and unvoiced consonants, and noisy breaths. Simple zero-crossing counters or basic autocorrelation trackers frequently suffer from **octave errors** (jumping to $2F_0$ or $F_0/2$) or misclassifying inhales as high-pitched notes.

To solve this, the engine uses **Praat** through `praat-parselmouth`, specifically Praat's high-accuracy autocorrelation pitch tracker (`to_pitch_ac`) sampled on a `5 ms` grid (`200` frames per second) across the human vocal range of `65 Hz` to `1000 Hz`:

- **Viterbi path optimization:** Rather than guessing each 5 ms frame in isolation, Praat evaluates multiple candidates per frame and finds the globally optimal continuous pitch path via dynamic programming (`octave_jump_cost = 0.55`, `voiced_unvoiced_cost = 0.18`).
- **Strict breath and fricative rejection:** A common pitfall in pitch correction is misclassifying an inhale (`"hhh"`) or sibilant (`"s"`, `"f"`, `"sh"`) as voiced at `700–1000 Hz`, creating a high-pitched whistle. To eliminate this, the engine splits the signal into `< 850 Hz` and `> 2000 Hz` bands and checks four criteria on every frame:
  1. **Energy floor:** Frames with RMS below `0.012` are treated as silence.
  2. **Spectral tilt:** Any frame where high-band RMS exceeds `1.15×` low-band RMS is rejected as unvoiced breath or sibilance.
  3. **Zero-crossing rate (ZCR):** Sample-rate-scaled ZCR (`4600 / sr`) filters out turbulent high-frequency noise.
  4. **Periodicity strength:** Only frames with Praat autocorrelation strength `>= 0.48` are accepted as voiced.
- **Temporal cleanup:** Tiny 1–2 frame unvoiced gaps inside steady vowels are bridged, while isolated voiced blips shorter than `35 ms` (`7` frames) during sharp inhales are discarded.

### 3. Automatic Key Detection (Krumhansl-Schmuckler Algorithm)

In rap and modern pop production, one of the fastest ways to ruin an auto-pitch effect is setting the wrong key or scale—your voice gets pulled onto clashing notes that fight the beat. That is why **Auto Key** is built directly into the engine and enabled by default.

First, every voiced frequency $f$ is converted into a continuous MIDI pitch number anchored to standard concert tuning ($A_4 = 440\text{ Hz}$):

$$m = 69 + 12 \log_2\!\left(\frac{f}{440}\right)$$

Notice that $m$ is kept as a floating-point number rather than immediately rounded to an integer. That matters because an untuned singer might consistently sing 35 cents flat or sharp of a scale tone. To measure the tonal center accurately despite pitch imperfections, the engine builds a **12-bin continuous Gaussian chroma histogram** across all 12 pitch classes (`C` through `B`):

- Each voiced frame distributes its RMS energy smoothly across nearby pitch classes using a Gaussian kernel ($\sigma = 0.28$ semitones).
- The opening and closing 10% of voiced frames receive a `1.35×` edge weight because vocal phrases frequently begin or resolve on the tonic or fifth of the key.
- If a singer performs an almost completely monotone phrase (more than `72%` of total energy concentrated on one pitch class), the detector immediately locks onto that pitch class's Natural Minor scale rather than guessing randomly.

For full melodies, the engine correlates the 12-bin vocal chroma profile against all 24 **Krumhansl-Schmuckler tonal profiles** (12 Major keys and 12 Natural Minor keys). These empirically derived music-cognition profiles capture the statistical hierarchy of scale degrees in Western tonality. Each candidate key is scored by combining its Pearson correlation with the Krumhansl-Schmuckler template (`0.65` weight), the fraction of vocal energy falling cleanly inside that scale's 7 notes (`0.55` weight), and a tonic reinforcement bonus (`0.22` weight). The highest-scoring key and scale are applied automatically before pitch quantization and synced straight back to the UI's **Key** and **Scale** selectors.

### 4. The 3-Stage Anti-Volatility Scale Quantizer

One of the hardest problems in building auto-pitch software is making note selection feel **decisive and musical rather than volatile**. If an algorithm simply rounds every 5 ms frame independently to the nearest scale note, any slight vocal vibrato or pitch drift near the midpoint between two notes causes frantic flickering (`D4 → D#4 → D4 → D#4`), which sounds broken and distracting.

To prevent volatile note switching while preserving sharp, locked pitches, `autotune_engine.py` uses a **3-stage anti-volatility quantizer** on every contiguous voiced phrase:

1. **45 ms median note-intent filter:** Before choosing target notes, the raw MIDI contour is passed through a 9-frame median filter (`scipy.signal.medfilt`). Unlike a moving average—which blurs sharp note jumps into sluggish ramps—a median filter preserves crisp step transitions while stripping out brief single-frame ripples and vibrato overshoots. Importantly, this smoothed curve is used *only* to decide which target scale note the singer intended; pitch error is still measured against the true raw pitch so correction lands dead-on.
2. **24-cent transition hysteresis:** Once the quantizer locks onto a scale note $N$, it refuses to switch to a neighboring scale note $N'$ unless the smoothed pitch travels at least `24 cents` (nearly a quarter of a semitone) past the midpoint toward $N'$. This deadband eliminates boundary oscillation completely.
3. **70 ms minimum-note-dwell filter:** After hysteresis quantization, the engine groups consecutive identical target notes into runs. Any fleeting intermediate run shorter than `14` frames (`70 ms`, baked in by locking Note Clarity at `100%`) is automatically absorbed into its longer neighboring note. This removes accidental passing glitches during rapid slides while leaving intentional melodic steps untouched.

Once the stabilized target pitch sequence $T[i]$ is determined, the engine calculates the actual correction offset using the two main user controls:

- **Correction Amount (`0–100%`):** Scales how far toward the target scale note the pitch is pulled: $\Delta_{\text{desired}}[i] = (T[i] - R[i]) \cdot \text{amount}$. At `100%`, the voice locks directly onto the scale tone; lower values pull the vocal closer to the note while leaving some of the original pitch deviation intact.
- **Retune Speed (`0–250 ms`):** Controls an exponential one-pole smoother applied to the correction offset rather than to the absolute pitch. Smoothing the *offset* is a crucial detail: if you jump cleanly from one in-tune note to another, the offset stays near zero and your natural interval jump isn't smeared. Meanwhile, when your pitch crosses from one quantized step to another, `Retune Speed` governs how fast the snap occurs. At `0 ms`, the offset snaps instantaneously (`α = 1.0`), producing the iconic sharp staircase effect heard throughout rap music. At `30–120 ms`, transitions glide smoothly and naturally.

Because the engine also locks internal pitch-flattening stability at `100%`, every sustained note settles cleanly onto a dead-steady horizontal pitch plateau without residual warble.

### 5. Voice-Preserving TD-PSOLA Resynthesis and Post-Processing

Detecting and computing the target pitch curve is only half of auto-pitch—the other half is actually shifting the vocal waveform to follow that new pitch curve without destroying the singer's voice or changing the timing of the words.

There are two broad families of vocal pitch-shifting algorithms:

- **Parametric vocoders** (such as WORLD or phase vocoders) decompose the audio into synthetic spectral envelopes and re-generate the voice from an artificial impulse train and noise source. While powerful for extreme voice transformations, they often impart a synthetic, buzzier texture that makes it harder to recognize your own real voice.
- **Time-Domain Pitch-Synchronous Overlap-Add (TD-PSOLA)** works directly on the **original recorded waveform**. It locates each individual glottal cycle (pitch mark), extracts short Hann-windowed segments centered on those glottal pulses, and overlap-adds them at the new target spacing $T_{\text{out}} = f_s / F_{\text{target}}$. Because the grains come directly from your real recording and stay unstretched within each window, your natural vocal tract resonances (formants) and personal voice character remain intact.

Farsi's Auto-Tune uses **Praat's C++ Overlap-Add TD-PSOLA engine** (`praat-parselmouth`):

1. **Phase-accurate glottal pulse alignment:** During the initial analysis pass, Praat builds a `PointProcess (cc)` directly from the cleaned vocal signal and our Viterbi pitch object, then injects those exact glottal marks into the cached `Manipulation` object via `Replace pulses`. This guarantees tight alignment between pitch detection, breath rejection, and overlap-add grain boundaries.
2. **Cached PitchTier resynthesis:** On every parameter change, the engine clears the `PitchTier`, populates it with our stabilized target frequencies at every voiced `5 ms` timestamp, replaces the tier on the cached `Manipulation`, and calls `Get resynthesis (overlap-add)`. Because analysis is cached, resynthesis completes in around `90–150 ms`.
3. **Vocal presence polish:** With Note Clarity locked at `100%`, the resynthesized vocal passes through a gentle, zero-phase `+1.8 dB` peaking filter centered at `3.2 kHz` (`Q = 0.85`). This subtle studio presence boost helps the locked pitch cut cleanly through headphones or speakers without introducing harshness or hollow comb-filter ringing.
4. **Seamless unvoiced breath and consonant crossfade:** Even a great PSOLA engine is unnecessary during silent pauses, breaths, and unvoiced consonants (`s`, `t`, `k`, `f`). The engine constructs a sample-accurate voicing envelope smoothed with a `12 ms` Hann convolution kernel and crossfades smoothly back to the clean original recording wherever `voiced == False`. As a result, inhales stay 100% natural and crisp consonants never sound metallic.
5. **Safety limiting and stereo WAV export:** Finally, a transparent soft-clipping brickwall ceiling at `0.94` prevents digital clipping before `soundfile` encodes the result into an in-memory 16-bit PCM stereo WAV ready for browser playback or download.

---

## The Web Interface and Live Pitch Visualization

The browser frontend inside `web/` was designed to stay minimal, responsive, and uncluttered while giving immediate visual feedback on what the auto-pitch engine is doing:

- **Direct recording with live pitch tracking:** Pressing **Record** captures mono PCM audio via the Web Audio API while an `AnalyserNode` runs a lightweight 2×-decimated YIN estimator (~40 fps) so you see live amber **Input** and cyan **Output** curves plus live **Pitch Monitor** notes as you sing.
- **Playback, scrubbing, and hot-swapping:** Stopping a recording (or uploading `.wav`, `.mp3`, `.ogg`, `.m4a`) sends the clip to Python and starts looped playback automatically. Clicking the waveform seeks instantly, and slider tweaks hot-swap the audio seamlessly.
- **Scales, Auto Key, and Export:** `scales.py` includes 18 scales and modes, **Auto Key** toggles automatic key detection, **All** switches to Chromatic mode, **Autotune On** (`B`) toggles clean bypass, and **Export WAV** downloads `farsis_autotune.wav` from `/api/export`.

---

## Getting Started

### Prerequisites

- **Python 3.10+** (tested on Python 3.13)
- A modern browser with microphone permission (Chrome, Edge, Firefox, or Safari)

### Installation

Clone the repository and install the Python dependencies:

```bash
git clone https://github.com/MrFarsi16/farsis-autotune.git
cd farsis-autotune
pip install -r requirements.txt
```

### Running the App

Start the local Python server:

```bash
python server.py
```

By default, the server listens on port `8765` (you can also pass a custom port, e.g., `python server.py 9000`). Open your browser and navigate to:

```text
http://127.0.0.1:8765/
```

### Controls and Shortcuts

- **Record (`R`):** Start or stop microphone recording with live pitch visualization.
- **Play / Pause (`Space`):** Toggle playback of the processed recording.
- **Loop:** Keep your take looping continuously while adjusting parameters.
- **Upload Audio:** Process any existing vocal audio file from your computer.
- **Export WAV:** Download your pitch-corrected vocal as a 16-bit stereo `.wav`.
- **Autotune On / Bypassed (`B`):** Toggle pitch correction on and off for instant A/B comparison.
- **Key / Scale / Auto Key / All:** Choose your musical key manually or let Krumhansl-Schmuckler key detection lock it automatically.
- **Retune Speed (`0–250 ms`):** `0 ms` for instant rap-style pitch snaps; `30–100 ms` for smoother, more natural vocal correction.
- **Correction Amount (`0–100%`):** Controls how tightly your voice is pulled onto the scale notes.
