from __future__ import annotations

import io
import math
import threading
import time
from typing import Any

import numpy as np
import parselmouth
from parselmouth.praat import call
from scipy import signal
import soundfile as sf

from scales import DEFAULT_PARAMS, NOTE_NAMES, SCALES, build_scale_mask

TIME_STEP = 0.005
PITCH_FLOOR = 65.0
PITCH_CEILING = 1000.0

KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], dtype=np.float64)
KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17], dtype=np.float64)

def freq_to_midi(freq: float, ref_a4: float = 440.0) -> float:
    if freq <= 0.0 or not math.isfinite(freq):
        return 0.0
    return 69.0 + 12.0 * math.log2(freq / ref_a4)

def midi_to_freq(midi: float, ref_a4: float = 440.0) -> float:
    return ref_a4 * (2.0 ** ((midi - 69.0) / 12.0))

def midi_to_note_name(midi: float) -> str:
    if not math.isfinite(midi) or midi <= 0.0:
        return "--"
    r = int(round(midi))
    pc = ((r % 12) + 12) % 12
    octv = (r // 12) - 1
    return f"{NOTE_NAMES[pc]}{octv}"

def _nearest_scale_midi(midi: float, scale_mask: list[bool], locked_midi: float | None, hyst_semi: float) -> float:
    if not any(scale_mask):
        return float(round(midi))

    base = int(round(midi))
    best_midi = base
    best_dist = 1e9
    for off in range(-12, 13):
        cand = base + off
        if scale_mask[cand % 12]:
            d = abs(midi - cand)
            if d < best_dist:
                best_dist = d
                best_midi = cand

    if locked_midi is not None:
        locked_int = int(round(locked_midi))
        if scale_mask[locked_int % 12]:
            dist_locked = abs(midi - locked_midi)
            if best_midi != locked_int and dist_locked <= best_dist + hyst_semi:
                return float(locked_int)
    return float(best_midi)

def _stabilize_target_notes(
    raw_midis: np.ndarray,
    voiced: np.ndarray,
    scale_mask: list[bool],
    hyst_cents: float = 24.0,
    min_dwell_frames: int = 12,
) -> np.ndarray:
    n = len(raw_midis)
    target = np.zeros(n, dtype=np.float64)
    hyst_semi = hyst_cents / 100.0

    i = 0
    while i < n:
        if not voiced[i]:
            i += 1
            continue
        start = i
        while i < n and voiced[i]:
            i += 1
        end = i
        seg = raw_midis[start:end].copy()
        seg_len = len(seg)

        if seg_len >= 9:
            intent = signal.medfilt(seg, kernel_size=9)
        elif seg_len >= 5:
            intent = signal.medfilt(seg, kernel_size=5)
        elif seg_len >= 3:
            intent = signal.medfilt(seg, kernel_size=3)
        else:
            intent = seg

        q = np.zeros(seg_len, dtype=np.float64)
        locked: float | None = None
        for k in range(seg_len):
            locked = _nearest_scale_midi(float(intent[k]), scale_mask, locked, hyst_semi)
            q[k] = locked

        if seg_len > min_dwell_frames:
            runs: list[list[Any]] = []
            r_start = 0
            for k in range(1, seg_len):
                if q[k] != q[r_start]:
                    runs.append([r_start, k, q[r_start]])
                    r_start = k
            runs.append([r_start, seg_len, q[r_start]])

            for idx in range(len(runs)):
                rs, re, _ = runs[idx]
                if (re - rs) < min_dwell_frames:
                    if idx > 0 and idx + 1 < len(runs):
                        prev_len = runs[idx - 1][1] - runs[idx - 1][0]
                        next_len = runs[idx + 1][1] - runs[idx + 1][0]
                        runs[idx][2] = runs[idx - 1][2] if prev_len >= next_len else runs[idx + 1][2]
                    elif idx > 0 and (runs[idx - 1][1] - runs[idx - 1][0]) >= min_dwell_frames:
                        runs[idx][2] = runs[idx - 1][2]
                    elif idx + 1 < len(runs) and (runs[idx + 1][1] - runs[idx + 1][0]) >= min_dwell_frames:
                        runs[idx][2] = runs[idx + 1][2]

            for rs, re, note_val in runs:
                q[rs:re] = note_val

        target[start:end] = q

    return target

def _estimate_best_key(raw_midis: np.ndarray, voiced: np.ndarray, rms_arr: np.ndarray) -> dict[str, Any]:
    voiced_idx = np.where(voiced & (raw_midis >= 30.0) & (raw_midis <= 96.0))[0]
    if len(voiced_idx) == 0:
        return {
            "lowNote": "--",
            "highNote": "--",
            "suggestedRoot": 0,
            "suggestedRootName": "C",
            "suggestedScaleId": "minor",
            "detected": False,
        }

    vals = np.sort(raw_midis[voiced_idx])
    low_note = midi_to_note_name(float(vals[int(len(vals) * 0.08)]))
    high_note = midi_to_note_name(float(vals[int(len(vals) * 0.92)]))

    chroma = np.zeros(12, dtype=np.float64)
    sigma = 0.28
    inv_2s2 = 1.0 / (2.0 * sigma * sigma)
    n_v = len(voiced_idx)

    for rank, idx in enumerate(voiced_idx):
        m = float(raw_midis[idx])
        pc_cont = m % 12.0
        edge_w = 1.35 if (rank < max(4, n_v // 10) or rank >= n_v - max(4, n_v // 10)) else 1.0
        w = max(0.05, float(rms_arr[idx])) * edge_w
        for pc in range(12):
            d = abs(pc_cont - pc)
            d = min(d, 12.0 - d)
            if d < 1.2:
                chroma[pc] += w * math.exp(-(d * d) * inv_2s2)

    total_energy = float(np.sum(chroma))
    if total_energy > 1e-9:
        top_pc = int(np.argmax(chroma))
        if chroma[top_pc] / total_energy > 0.72:
            return {
                "lowNote": low_note,
                "highNote": high_note,
                "suggestedRoot": top_pc,
                "suggestedRootName": NOTE_NAMES[top_pc],
                "suggestedScaleId": "minor",
                "detected": True,
            }

    c_mean = float(np.mean(chroma))
    c_centered = chroma - c_mean
    c_norm = float(np.linalg.norm(c_centered)) + 1e-12

    best_root = int(np.argmax(chroma))
    best_scale = "minor"
    best_score = -1e9

    for r in range(12):
        for sc_id, base_prof in (("major", KS_MAJOR), ("minor", KS_MINOR)):
            prof = np.roll(base_prof, r)
            p_centered = prof - float(np.mean(prof))
            corr = float(np.dot(c_centered, p_centered)) / (c_norm * (float(np.linalg.norm(p_centered)) + 1e-12))

            in_set = {(r + iv) % 12 for iv in SCALES[sc_id]["intervals"]}
            in_ratio = sum(chroma[pc] for pc in in_set) / (total_energy + 1e-12)
            tonic_bonus = (chroma[r] / (total_energy + 1e-12)) * 0.22
            score = corr * 0.65 + in_ratio * 0.55 + tonic_bonus

            if score > best_score:
                best_score = score
                best_root = r
                best_scale = sc_id

    return {
        "lowNote": low_note,
        "highNote": high_note,
        "suggestedRoot": best_root,
        "suggestedRootName": NOTE_NAMES[best_root],
        "suggestedScaleId": best_scale,
        "detected": True,
    }

def _apply_presence_polish(audio: np.ndarray, sr: int, clarity_pct: float) -> np.ndarray:
    gain_db = (clarity_pct / 100.0) * 1.8
    if gain_db <= 0.15 or sr < 16000:
        return audio

    f0 = 3200.0
    q_val = 0.85
    A = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * f0 / sr
    alpha = math.sin(w0) / (2.0 * q_val)

    b0 = 1.0 + alpha * A
    b1 = -2.0 * math.cos(w0)
    b2 = 1.0 - alpha * A
    a0 = 1.0 + alpha / A
    a1 = -2.0 * math.cos(w0)
    a2 = 1.0 - alpha / A

    sos = np.array([[b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0]], dtype=np.float64)
    return signal.sosfiltfilt(sos, audio)

class PraatAutotuneEngine:

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.version = 0

        self.sr: int = 48000
        self.clean_mono: np.ndarray | None = None
        self.sound: parselmouth.Sound | None = None
        self.manip: Any = None
        self.times: np.ndarray | None = None
        self.raw_freqs: np.ndarray | None = None
        self.voiced: np.ndarray | None = None
        self.confidences: np.ndarray | None = None
        self.rms_frames: np.ndarray | None = None
        self.out_wav_bytes: bytes | None = None

    def _load_and_analyze(self, raw_wav_bytes: bytes) -> None:
        data, sr = sf.read(io.BytesIO(raw_wav_bytes), dtype="float64", always_2d=False)
        if data.ndim > 1:
            data = np.mean(data, axis=1)
        data = np.ascontiguousarray(data, dtype=np.float64)

        if len(data) > 64 and sr >= 8000:
            sos_hp = signal.butter(4, 75.0, btype="highpass", fs=sr, output="sos")
            data = signal.sosfiltfilt(sos_hp, data)

        peak = float(np.max(np.abs(data))) if len(data) > 0 else 0.0
        if 0.003 < peak < 0.84:
            gain = min(10.0, 0.84 / peak)
            data = np.clip(data * gain, -1.0, 1.0)

        sos_lf = signal.butter(3, 850.0, btype="lowpass", fs=sr, output="sos")
        sos_hf = signal.butter(3, 2000.0, btype="highpass", fs=sr, output="sos")
        x_lf = signal.sosfiltfilt(sos_lf, data)
        x_hf = signal.sosfiltfilt(sos_hf, data)

        snd = parselmouth.Sound(data, sampling_frequency=float(sr))

        pitch = snd.to_pitch_ac(
            time_step=TIME_STEP,
            pitch_floor=PITCH_FLOOR,
            pitch_ceiling=PITCH_CEILING,
            very_accurate=True,
            silence_threshold=0.035,
            voicing_threshold=0.48,
            octave_cost=0.03,
            octave_jump_cost=0.55,
            voiced_unvoiced_cost=0.18,
        )

        manip = call(snd, "To Manipulation", TIME_STEP, PITCH_FLOOR, PITCH_CEILING)
        pp = call([snd, pitch], "To PointProcess (cc)")
        call([manip, pp], "Replace pulses")

        times = np.asarray(pitch.xs(), dtype=np.float64)
        p_freqs = np.asarray(pitch.selected_array["frequency"], dtype=np.float64)
        p_strengths = np.asarray(pitch.selected_array["strength"], dtype=np.float64)

        n_frames = len(times)
        raw_freqs = np.zeros(n_frames, dtype=np.float64)
        voiced = np.zeros(n_frames, dtype=bool)
        confidences = np.zeros(n_frames, dtype=np.float64)
        rms_frames = np.zeros(n_frames, dtype=np.float64)

        win_half = max(64, int(sr * 0.015))
        n_samples = len(data)
        max_zcr = 4600.0 / float(sr)

        for idx, tm in enumerate(times):
            c = int(tm * sr)
            s0 = max(0, c - win_half)
            s1 = min(n_samples, c + win_half)
            if s1 > s0:
                seg = data[s0:s1]
                rms_val = float(np.sqrt(np.mean(seg * seg)))
                rms_frames[idx] = rms_val
                lf_rms = float(np.sqrt(np.mean(x_lf[s0:s1] ** 2)))
                hf_rms = float(np.sqrt(np.mean(x_hf[s0:s1] ** 2)))
                zcr = float(np.mean(seg[:-1] * seg[1:] < 0.0)) if len(seg) > 1 else 0.0
                is_breath_or_hiss = (rms_val < 0.012) or (hf_rms > lf_rms * 1.15) or (zcr > max_zcr)
            else:
                is_breath_or_hiss = True

            if is_breath_or_hiss:
                continue

            p_val = float(p_freqs[idx])
            p_str = float(p_strengths[idx])
            if math.isfinite(p_val) and PITCH_FLOOR <= p_val <= PITCH_CEILING and p_str >= 0.48:
                raw_freqs[idx] = p_val
                voiced[idx] = True
                confidences[idx] = max(0.0, min(1.0, p_str))

        for idx in range(1, n_frames - 1):
            if not voiced[idx] and voiced[idx - 1] and voiced[idx + 1]:
                ratio = raw_freqs[idx + 1] / max(1e-6, raw_freqs[idx - 1])
                if 0.84 <= ratio <= 1.19:
                    voiced[idx] = True
                    raw_freqs[idx] = 0.5 * (raw_freqs[idx - 1] + raw_freqs[idx + 1])
                    confidences[idx] = 0.75

        i = 0
        while i < n_frames:
            if not voiced[i]:
                i += 1
                continue
            rs = i
            while i < n_frames and voiced[i]:
                i += 1
            if (i - rs) < 7:
                voiced[rs:i] = False
                raw_freqs[rs:i] = 0.0
                confidences[rs:i] = 0.0

        self.sr = int(sr)
        self.clean_mono = data
        self.sound = snd
        self.manip = manip
        self.times = times
        self.raw_freqs = raw_freqs
        self.voiced = voiced
        self.confidences = confidences
        self.rms_frames = rms_frames

    def process(self, user_params: dict[str, Any], raw_wav_bytes: bytes | None = None) -> dict[str, Any]:
        with self.lock:
            t0 = time.perf_counter()

            if raw_wav_bytes is not None:
                self._load_and_analyze(raw_wav_bytes)

            if self.clean_mono is None or self.sound is None or self.times is None:
                raise ValueError("No audio recorded or uploaded yet.")

            p = dict(DEFAULT_PARAMS)
            p.update(user_params or {})

            enabled = bool(p.get("enabled", True))
            auto_key = bool(p.get("autoKey", False))
            ref_a4 = float(p.get("refA4", 440.0))

            times = self.times
            raw_freqs = self.raw_freqs
            voiced = self.voiced
            assert raw_freqs is not None and voiced is not None and self.rms_frames is not None
            n_frames = len(times)

            raw_midis = np.array(
                [freq_to_midi(float(f), ref_a4) if v else 0.0 for f, v in zip(raw_freqs, voiced)],
                dtype=np.float64,
            )

            key_info = _estimate_best_key(raw_midis, voiced, self.rms_frames)

            if auto_key and key_info.get("detected"):
                root_note = int(key_info["suggestedRoot"])
                scale_id = str(key_info["suggestedScaleId"])
                scale_mask = build_scale_mask(root_note, scale_id)
            else:
                root_note = int(p.get("rootNote", 0))
                scale_id = str(p.get("scaleId", "minor"))
                mask = p.get("scaleMask")
                if scale_id == "custom" and isinstance(mask, list) and len(mask) == 12:
                    scale_mask = [bool(b) for b in mask]
                else:
                    scale_mask = build_scale_mask(root_note, scale_id)

            retune_ms = max(0.0, min(250.0, float(p.get("retuneSpeed", 30.0))))
            clarity_pct = 100.0
            robot_pct = 100.0
            corr_amount = max(0.0, min(100.0, float(p.get("correctionAmount", 90.0)))) / 100.0
            transpose_st = 0.0
            detune_cents = 0.0
            formant_shift_st = 0.0

            min_dwell = int(round(10 + (clarity_pct / 100.0) * 4))
            target_midis = _stabilize_target_notes(
                raw_midis, voiced, scale_mask, hyst_cents=24.0, min_dwell_frames=min_dwell
            )

            hop_ms = TIME_STEP * 1000.0
            corrected_midis = np.zeros(n_frames, dtype=np.float64)
            robot_factor = robot_pct / 100.0
            eff_retune_ms = max(5.0, retune_ms)
            alpha_retune = 1.0 - math.exp(-hop_ms / eff_retune_ms)
            slow_alpha = 1.0 - math.exp(-hop_ms / 75.0)
            transpose_total = transpose_st + (detune_cents / 100.0)

            smooth_offset = 0.0
            slow_midi = 60.0
            was_voiced = False

            for i in range(n_frames):
                if not voiced[i]:
                    was_voiced = False
                    continue

                rm = float(raw_midis[i])
                tm = float(target_midis[i])

                if not was_voiced:
                    slow_midi = rm
                else:
                    slow_midi += (rm - slow_midi) * slow_alpha

                natural_vib = max(-0.65, min(0.65, rm - slow_midi))
                vib_preserve = (1.0 - robot_factor) * 0.72

                desired_offset = (tm - rm) * corr_amount
                if not was_voiced or retune_ms <= 1.0:
                    smooth_offset = desired_offset
                else:
                    smooth_offset += (desired_offset - smooth_offset) * alpha_retune

                out_m = rm + smooth_offset + (natural_vib * vib_preserve * corr_amount) + transpose_total
                corrected_midis[i] = out_m
                was_voiced = True

            if not enabled:
                out_audio = self.clean_mono.copy()
            else:
                pitch_tier = call(self.manip, "Extract pitch tier")
                call(pitch_tier, "Remove points between", 0.0, self.sound.duration)

                min_tgt_hz = 1e9
                max_tgt_hz = 0.0
                for i in range(n_frames):
                    if voiced[i] and corrected_midis[i] > 12.0:
                        tgt_hz = max(42.0, min(1800.0, midi_to_freq(float(corrected_midis[i]), ref_a4)))
                        call(pitch_tier, "Add point", float(times[i]), tgt_hz)
                        if tgt_hz < min_tgt_hz:
                            min_tgt_hz = tgt_hz
                        if tgt_hz > max_tgt_hz:
                            max_tgt_hz = tgt_hz

                call([self.manip, pitch_tier], "Replace pitch tier")
                out_snd = call(self.manip, "Get resynthesis (overlap-add)")

                if abs(formant_shift_st) >= 0.05 and max_tgt_hz > 0:
                    formant_ratio = 2.0 ** (formant_shift_st / 12.0)
                    f_floor = max(35.0, min(PITCH_FLOOR, min_tgt_hz * 0.80))
                    f_ceil = min(2000.0, max(PITCH_CEILING, max_tgt_hz * 1.25))
                    out_snd = call(out_snd, "Change gender", f_floor, f_ceil, formant_ratio, 0.0, 1.0, 1.0)

                out_audio = np.asarray(out_snd.values[0], dtype=np.float64)

                target_len = len(self.clean_mono)
                if len(out_audio) < target_len:
                    out_audio = np.pad(out_audio, (0, target_len - len(out_audio)))
                elif len(out_audio) > target_len:
                    out_audio = out_audio[:target_len]

                out_audio = _apply_presence_polish(out_audio, self.sr, clarity_pct)

                sample_times = np.arange(target_len, dtype=np.float64) / self.sr
                voiced_mask = np.interp(sample_times, times, voiced.astype(np.float64), left=0.0, right=0.0)
                fade_samples = max(16, int(self.sr * 0.012))
                kernel = np.hanning(fade_samples)
                kernel /= np.sum(kernel)
                voiced_env = np.clip(np.convolve(voiced_mask, kernel, mode="same"), 0.0, 1.0)
                out_audio = self.clean_mono * (1.0 - voiced_env) + out_audio * voiced_env

                peak_out = float(np.max(np.abs(out_audio))) if len(out_audio) > 0 else 0.0
                if peak_out > 0.94:
                    out_audio = np.tanh(out_audio * (0.94 / peak_out) * 1.12) / math.tanh(1.12)

            stereo = np.column_stack([out_audio, out_audio]).astype(np.float32)
            wav_buf = io.BytesIO()
            sf.write(wav_buf, stereo, self.sr, subtype="PCM_16", format="WAV")
            self.out_wav_bytes = wav_buf.getvalue()
            self.version += 1

            stride = max(1, int(round(0.025 / TIME_STEP)))
            tel_frames = []
            for i in range(0, n_frames, stride):
                is_v = bool(voiced[i])
                tel_frames.append({
                    "t": round(float(times[i]), 3),
                    "dm": round(float(raw_midis[i]), 2) if is_v else 0.0,
                    "cm": round(float(corrected_midis[i] if enabled else raw_midis[i]), 2) if is_v else 0.0,
                    "v": is_v,
                })

            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            return {
                "ok": True,
                "version": self.version,
                "processMs": round(elapsed_ms, 1),
                "audioUrl": f"/api/audio?v={self.version}",
                "appliedKey": {
                    "rootNote": root_note,
                    "rootName": NOTE_NAMES[root_note],
                    "scaleId": scale_id,
                    "scaleMask": scale_mask,
                },
                "telemetry": {
                    "sampleRate": self.sr,
                    "duration": round(len(out_audio) / self.sr, 4),
                    **key_info,
                    "frames": tel_frames,
                },
            }
