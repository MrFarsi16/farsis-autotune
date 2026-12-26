NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
IS_BLACK_KEY = [False, True, False, True, False, False, True, False, True, False, True, False]

SCALES = {
    "chromatic": {"name": "Chromatic (All 12)", "intervals": [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]},
    "major": {"name": "Major (Ionian)", "intervals": [0, 2, 4, 5, 7, 9, 11]},
    "minor": {"name": "Natural Minor (Aeolian)", "intervals": [0, 2, 3, 5, 7, 8, 10]},
    "harmonicMinor": {"name": "Harmonic Minor", "intervals": [0, 2, 3, 5, 7, 8, 11]},
    "melodicMinor": {"name": "Melodic Minor", "intervals": [0, 2, 3, 5, 7, 9, 11]},
    "majorPentatonic": {"name": "Major Pentatonic", "intervals": [0, 2, 4, 7, 9]},
    "minorPentatonic": {"name": "Minor Pentatonic", "intervals": [0, 3, 5, 7, 10]},
    "blues": {"name": "Blues", "intervals": [0, 3, 5, 6, 7, 10]},
    "dorian": {"name": "Dorian", "intervals": [0, 2, 3, 5, 7, 9, 10]},
    "phrygian": {"name": "Phrygian", "intervals": [0, 1, 3, 5, 7, 8, 10]},
    "lydian": {"name": "Lydian", "intervals": [0, 2, 4, 6, 7, 9, 11]},
    "mixolydian": {"name": "Mixolydian", "intervals": [0, 2, 4, 5, 7, 9, 10]},
    "locrian": {"name": "Locrian", "intervals": [0, 1, 3, 5, 6, 8, 10]},
    "wholeTone": {"name": "Whole Tone", "intervals": [0, 2, 4, 6, 8, 10]},
    "hirajoshi": {"name": "Hirajoshi (Japanese)", "intervals": [0, 2, 3, 7, 8]},
    "doubleHarmonic": {"name": "Double Harmonic (Arabic)", "intervals": [0, 1, 4, 5, 7, 8, 11]},
    "rootFifth": {"name": "Power (Root + 5th)", "intervals": [0, 7]},
    "rootOnly": {"name": "Monotone (Root Only)", "intervals": [0]},
    "custom": {"name": "Custom", "intervals": [0, 2, 3, 5, 7, 8, 10]},
}

def build_scale_mask(root_note: int, scale_id: str) -> list[bool]:
    scale = SCALES.get(scale_id, SCALES["minor"])
    mask = [False] * 12
    for iv in scale["intervals"]:
        mask[(root_note + iv) % 12] = True
    return mask

DEFAULT_PARAMS = {
    "enabled": True,
    "autoKey": True,
    "rootNote": 0,
    "scaleId": "minor",
    "scaleMask": build_scale_mask(0, "minor"),
    "refA4": 440.0,
    "retuneSpeed": 30.0,
    "noteClarity": 100.0,
    "robotLock": 100.0,
    "correctionAmount": 90.0,
}
