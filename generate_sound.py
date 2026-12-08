import array
import math
import random
import wave
from pathlib import Path

out = Path(__file__).resolve().parent / "vesper"
rate = 16000


def add_call(sound, start, duration, frequency, sweep, level, flutter):
    start_frame = round(start * rate)
    frame_count = round(duration * rate)
    phase = 0
    for i in range(frame_count):
        position = i / (frame_count - 1)
        time = i / rate
        pitch = frequency + sweep * math.sin(math.pi * position) + 35 * math.sin(math.tau * 22 * time)
        phase += math.tau * pitch / rate
        envelope = math.sin(math.pi * position) ** 1.8
        pulse = 0.65 + 0.35 * math.cos(math.tau * flutter * time)
        voice = math.sin(phase) + 0.12 * math.sin(2 * phase)
        sound[start_frame + i] += round(level * envelope * pulse * voice)


def add_woodland_calls(sound):
    # Let quiet stretches of rain separate each group of calls.
    for start, notes, pitch, sweep in [
        (2.8, 2, 1770, 440), (10.7, 3, 2050, -290),
        (21.8, 2, 1610, 520), (37.6, 3, 1940, 330), (47.5, 2, 2240, -410),
    ]:
        for note in range(notes):
            add_call(sound, start + note * 0.29, 0.17 + note * 0.025,
                     pitch + note * 115, sweep, 1180 - 120 * note, 16)

    for start in (5.8, 7.2, 14.1, 15.6, 17.2, 26.3, 27.9, 32.8, 41.8, 43.0, 51.0):
        for pulse in range(3):
            add_call(sound, start + pulse * 0.09, 0.065, 3790 + 45 * pulse,
                     90, 340 - 45 * pulse, 43)


for name, seed, blend, volume in [("rain", 33, 0.11, 0.22), ("surf", 72, 0.018, 0.42)]:
    random_value = random.Random(seed)
    soft = 0
    sound = array.array("h")
    seconds = 55 if name == "rain" else 19
    for i in range(rate * seconds):
        value = random_value.uniform(-1, 1)
        soft += blend * (value - soft)
        swell = 0.78 + 0.21 * math.sin(math.tau * i / rate / 6)
        sound.append(round(32767 * (soft + (value - soft) * 0.025) * volume * swell))

    for i in range(rate):
        alpha = i / rate
        sound[i] = round(sound[-rate + i] * (1 - alpha) + sound[i] * alpha)
    del sound[-rate:]
    if name == "rain":
        add_woodland_calls(sound)
    with wave.open(str(out / (name + ".wav")), "wb") as track:
        track.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        track.writeframes(sound.tobytes())
