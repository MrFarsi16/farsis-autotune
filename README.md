# Farsi's Auto-Tune

A local, browser-based automatic pitch-correction studio built with Python signal processing and a lightweight web interface. Record directly from your mic (or upload an audio file), watch your live input and output pitch, detect your key automatically, tweak retune speed and correction strength, and export the result as a 16-bit stereo WAV.

## Why I Built This

I made this project out of curiosity about how **auto-pitch** actually works (to be specific, *"Auto-Tune"* is a brand name—the technology itself is automatic pitch correction) and my passion for music, especially **rap music**, where it is used constantly as both a vocal polish and a creative instrument. To understand what really happens to a voice under the hood instead of treating plugins like a black box, I decided to build it myself. The **HTML web page, CSS, and JavaScript frontend (`web/`)** were completely made by AI, and I also got help from AI on the **Python files (`autotune_engine.py`, `scales.py`, `server.py`)**.

## How It Works

1. **Audio Conditioning (`scipy`, `soundfile`):** Converts incoming audio to mono, strips low-end mic rumble with a zero-phase `75 Hz` Butterworth high-pass filter, and auto-normalizes quiet recordings.
2. **Pitch Detection & Breath Rejection (`praat-parselmouth`):** Uses Praat's Viterbi autocorrelation pitch tracker (`65–1000 Hz`, `5 ms` steps) paired with spectral-tilt, zero-crossing-rate, and periodicity checks so inhales and `"s"`/`"f"` consonants aren't misread as high-pitched whistles.
3. **Auto Key Detection:** Converts voiced pitches into a 12-bin Gaussian chroma histogram and correlates it against the 24 **Krumhansl-Schmuckler** major/minor tonal profiles to lock onto your key automatically.
4. **Anti-Volatility Pitch Quantizer:** Stabilizes note selection with a `45 ms` median filter, `24-cent` transition hysteresis, and a `70 ms` minimum-note-dwell filter so notes don't jitter near scale boundaries. **Retune Speed** (`0–250 ms`) and **Correction Amount** (`0–100%`) control the glide and pull strength.
5. **Voice-Preserving Resynthesis (TD-PSOLA):** Uses Praat's Overlap-Add TD-PSOLA aligned to your voice's glottal pulses (`PointProcess (cc)`) to shift pitch directly on your real waveform—keeping your voice recognizable—followed by a subtle `3.2 kHz` presence boost, a smooth `12 ms` dry crossfade on breaths/consonants, and a safety limiter.
6. **Web Interface (`server.py` + `web/`):** A local Python HTTP server exposes `/api/scales`, `/api/process`, `/api/audio`, and `/api/export`. The browser records mono PCM, displays live **Input → Output** pitch while recording, hot-swaps re-tuned audio on slider changes, and downloads `farsis_autotune.wav`.

## Project Files

```text
├── server.py           # Local Python HTTP server & API
├── autotune_engine.py  # Pitch detection, Auto Key, quantization & TD-PSOLA synthesis
├── scales.py           # Musical keys, scales & default settings
├── requirements.txt    # Python dependencies
└── web/
    ├── index.html      # Web UI layout
    ├── styles.css      # Styling
    └── app.js          # Mic capture, live pitch monitor, playback & API bridge
```

## Quick Start

```bash
git clone https://github.com/MrFarsi16/farsis-autotune.git
cd farsis-autotune
pip install -r requirements.txt
python server.py
```

Open **http://127.0.0.1:8765/** in your browser.

**Shortcuts:** `R` Record · `Space` Play/Pause · `B` Bypass On/Off
