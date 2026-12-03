"""Soundtrack for the CTA launch video, synthesized with numpy.

120 BPM in D major. A warm pad carries D - Bm - G - A in two-bar chords; a
soft pulse of ticks, bass and kick enters with the first footage; small
foley marks pointer clicks and panel wipes; and a shimmer of tiny blips
follows the network as it draws, like vehicles reporting their positions.
Times match comp.js.
"""
import wave
from pathlib import Path

import numpy as np

SR = 44100
DUR = 60.0
N = int(SR * DUR)
rng = np.random.default_rng(7)
L = np.zeros(N)
R = np.zeros(N)

BEAT = 0.5
PULSE_START, PULSE_END = 4.5, 54.5
END = 54.5


def midi(n):
    return 440.0 * 2 ** ((n - 69) / 12)


NOTES = {'C': 0, 'C#': 1, 'D': 2, 'D#': 3, 'E': 4, 'F': 5, 'F#': 6, 'G': 7, 'G#': 8, 'A': 9, 'A#': 10, 'B': 11}


def n(name):
    """'F#4' -> MIDI number."""
    pitch, octave = name[:-1], int(name[-1])
    return 12 * (octave + 1) + NOTES[pitch]


CHORDS = {
    'Dmaj9': ['D3', 'A3', 'C#4', 'E4', 'F#4'],
    'Bm9': ['B2', 'F#3', 'A3', 'C#4', 'D4'],
    'Gmaj9': ['G2', 'D3', 'F#3', 'A3', 'B3'],
    'Aadd9': ['A2', 'E3', 'B3', 'C#4', 'E4'],
}
ROOTS = {'Dmaj9': 'D2', 'Bm9': 'B1', 'Gmaj9': 'G2', 'Aadd9': 'A2'}
ARP = {
    'Dmaj9': ['D5', 'F#5', 'A5', 'E5', 'C#5', 'A4', 'F#5', 'E5'],
    'Bm9': ['B4', 'D5', 'F#5', 'C#5', 'A4', 'F#4', 'D5', 'C#5'],
    'Gmaj9': ['G4', 'B4', 'D5', 'A5', 'F#5', 'D5', 'B4', 'A4'],
    'Aadd9': ['A4', 'C#5', 'E5', 'B5', 'A5', 'E5', 'C#5', 'B4'],
}
CYCLE = ['Dmaj9', 'Bm9', 'Gmaj9', 'Aadd9']


def schedule():
    """Two-bar chords from the top, a dominant lift, and D on the end card."""
    out = []
    t, i = 0.0, 0
    while t < 52.0:
        out.append((t, min(t + 4.0, 52.0), CYCLE[i % 4]))
        t += 4.0
        i += 1
    out.append((52.0, END, 'Aadd9'))
    out.append((END, DUR, 'Dmaj9'))
    return out


def add(sig, start, gain=1.0, pan=0.0):
    i = int(start * SR)
    if i >= N:
        return
    sig = sig[: N - i]
    left = gain * np.cos((pan + 1) * np.pi / 4)
    right = gain * np.sin((pan + 1) * np.pi / 4)
    L[i:i + len(sig)] += sig * left
    R[i:i + len(sig)] += sig * right


def env(length, attack, release, total=None):
    total = total or length
    k = int(total * SR)
    e = np.ones(k)
    a = max(1, int(attack * SR))
    r = max(1, int(release * SR))
    e[:a] = 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, a))
    e[-r:] *= 0.5 + 0.5 * np.cos(np.linspace(0, np.pi, r))
    return e


def pad_voice(freq, seconds, cutoff=1500.0, detune_cents=0.0):
    f = freq * 2 ** (detune_cents / 1200)
    t = np.arange(int(seconds * SR)) / SR
    out = np.zeros_like(t)
    k = 1
    while k * f < 6000:
        amp = (1.0 / k) / (1 + (k * f / cutoff) ** 2)
        out += amp * np.sin(2 * np.pi * k * f * t + rng.uniform(0, 2 * np.pi))
        k += 1
    return out


def pluck(freq, seconds=0.9, decay=0.28, bright=0.25):
    t = np.arange(int(seconds * SR)) / SR
    s = np.sin(2 * np.pi * freq * t) + bright * np.sin(2 * np.pi * 4 * freq * t) * np.exp(-t / 0.05)
    s += 0.18 * np.sin(2 * np.pi * 2 * freq * t)
    if freq < 200:  # bass: harmonics that small speakers can reproduce
        s += 0.45 * np.sin(2 * np.pi * 2 * freq * t) * np.exp(-t / 0.25) + 0.22 * np.sin(2 * np.pi * 3 * freq * t) * np.exp(-t / 0.15)
    attack = np.minimum(1, t / 0.004)
    return s * attack * np.exp(-t / decay)


def kick(seconds=0.45):
    t = np.arange(int(seconds * SR)) / SR
    f = 56 + 80 * np.exp(-t / 0.04)
    phase = 2 * np.pi * np.cumsum(f) / SR
    body = np.sin(phase) * np.exp(-t / 0.13) * np.minimum(1, t / 0.002)
    click = np.sin(2 * np.pi * 2600 * t) * np.exp(-t / 0.004) * 0.25
    return body + click


def noise_burst(seconds, decay, color='high'):
    k = int(seconds * SR)
    x = rng.standard_normal(k)
    if color == 'high':
        x = np.diff(np.concatenate([[0], x]))  # crude high-pass
        x = np.diff(np.concatenate([[0], x]))
    t = np.arange(k) / SR
    return x * np.exp(-t / decay) * np.minimum(1, t / 0.0015)


def lowpass(x, cutoff):
    """FFT brick-wall with a soft knee; fine for these short sounds."""
    spec = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(len(x), 1 / SR)
    spec *= 1 / (1 + (freqs / cutoff) ** 4)
    return np.fft.irfft(spec, len(x))


def bandpass_noise(seconds, lo, hi):
    x = rng.standard_normal(int(seconds * SR))
    spec = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(len(x), 1 / SR)
    spec *= np.exp(-0.5 * ((np.log(np.maximum(freqs, 1)) - np.log(np.sqrt(lo * hi))) / (np.log(hi / lo) / 2)) ** 2)
    return np.fft.irfft(spec, len(x))


def bell(freq, seconds=2.2):
    t = np.arange(int(seconds * SR)) / SR
    parts = [(1, 1.0, 1.2), (2.0, 0.35, 0.7), (3.01, 0.18, 0.45), (5.42, 0.08, 0.2)]
    s = sum(a * np.sin(2 * np.pi * freq * r * t) * np.exp(-t / d) for r, a, d in parts)
    return s * np.minimum(1, t / 0.003)


# ------------------------------------------------------------------ pad
for start, end, name in schedule():
    length = end - start
    tail = 1.6
    for i, note in enumerate(CHORDS[name]):
        freq = midi(n(note))
        for cents, pan in ((-6, -0.55), (6, 0.55)):
            v = pad_voice(freq, length + tail, cutoff=2200 if end <= END else 2600, detune_cents=cents)
            e = env(length + tail, 0.9 if start > 0 else 2.2, tail + 0.4)
            gain = 0.030 if start < PULSE_START else 0.024
            if start >= END:
                gain = 0.034
            add(v * e, start, gain, pan * (0.4 + 0.15 * i))

# ------------------------------------------------------------------ pulse
beats = np.arange(PULSE_START, PULSE_END - 1e-6, BEAT)
for b in beats:
    chord = next(c for s, e, c in schedule() if s <= b < e)
    step = int(round((b - PULSE_START) / BEAT))
    # Bass on each beat 1 and 3, an octave lift on the last eighth of the bar.
    if step % 2 == 0:
        add(pluck(midi(n(ROOTS[chord])), 1.0, 0.32, 0.05), b, 0.26)
    # Kick enters with the overview and leaves for the end card.
    if 12.0 <= b < 54.0 and step % 2 == 0:
        add(kick(), b, 0.2)
    # Ticks on every eighth; offbeats louder, as a soft shaker.
    for k, half in enumerate((0.0, BEAT / 2)):
        tick = bandpass_noise(0.05, 4500, 9000) * np.exp(-np.arange(int(0.05 * SR)) / SR / (0.010 if k == 0 else 0.016))
        add(tick, b + half, 0.09 if k == 0 else 0.15, 0.25 if k else -0.2)

# Arpeggio, marimba-like, from the overview onward.
for i, b in enumerate(np.arange(12.0, PULSE_END - 1e-6, BEAT / 2)):
    chord = next(c for s, e, c in schedule() if s <= b < e)
    note = ARP[chord][i % 8]
    level = 0.06 if i % 2 == 0 else 0.042
    if 44.0 <= b < 49.0:
        level *= 1.15
    add(pluck(midi(n(note)), 0.7, 0.18, 0.35), b, level, 0.35 * np.sin(i * 0.7))

# A lift into the dark speed map and into rail.
for at in (19.0, 49.0):
    swell = bandpass_noise(1.4, 1500, 7000)
    t = np.arange(len(swell)) / SR
    shape = (t / t[-1]) ** 2.5 * (1 - np.exp(-(t[-1] - t) / 0.02))
    add(swell * shape, at - 1.4, 0.05)

# ------------------------------------------------------------------ foley
# Pointer clicks: a short, soft tock.
for c in (5.45, 6.85, 7.35, 7.85, 8.3, 9.3, 21.45, 31.05):
    click = lowpass(noise_burst(0.05, 0.004, 'white'), 3500) + 0.6 * pluck(1900, 0.05, 0.006, 0)
    add(click, c, 0.11)

# Panel wipes: a quick airy brush rising with the copper edge.
for w in (4.4, 8.45, 12.0, 19.0, 28.0, 34.0, 36.5, 40.2, 44.0, 49.0, 54.5):
    brush = bandpass_noise(0.42, 900, 5000)
    t = np.arange(len(brush)) / SR
    shape = np.sin(np.pi * t / t[-1]) ** 2
    add(brush * shape, w, 0.035)

# Chimes on the hook, the turn to dark, rail and the end card.
for at, note, gain in ((0.45, 'A5', 0.05), (19.0, 'D6', 0.045), (49.0, 'A5', 0.045), (54.55, 'D6', 0.055), (54.85, 'A6', 0.03)):
    add(bell(midi(n(note))), at, gain, 0.1)

# Intro shimmer: blips whose density follows the network drawing outward.
for t0 in np.sort(rng.uniform(0.25, 3.1, 260)):
    x = (t0 - 0.25) / 2.75
    density = (1 - x) ** 3  # outQuart's derivative, roughly
    if rng.uniform() > density * 1.4 + 0.1:
        continue
    blip = pluck(rng.choice([midi(n(p)) for p in ('A6', 'C#7', 'E7', 'F#6', 'D7')]), 0.08, 0.012, 0)
    add(blip, t0, 0.02, rng.uniform(-0.8, 0.8))
# End-card shimmer as the network draws again.
for t0 in np.sort(rng.uniform(54.6, 56.2, 140)):
    x = (t0 - 54.6) / 1.6
    if rng.uniform() > (1 - x) ** 3 * 1.4 + 0.1:
        continue
    blip = pluck(rng.choice([midi(n(p)) for p in ('A6', 'D7', 'F#6', 'E7')]), 0.08, 0.012, 0)
    add(blip, t0, 0.016, rng.uniform(-0.8, 0.8))

# ------------------------------------------------------------------ reverb and master
def reverb(x, seconds=2.4, decay=0.55, seed=0):
    r = np.random.default_rng(seed)
    t = np.arange(int(seconds * SR)) / SR
    ir = r.standard_normal(len(t)) * np.exp(-t / decay)
    ir = lowpass(ir, 5000)
    ir[: int(0.012 * SR)] = 0  # pre-delay
    ir /= np.sqrt(np.sum(ir ** 2))
    size = 1 << int(np.ceil(np.log2(len(x) + len(ir))))
    y = np.fft.irfft(np.fft.rfft(x, size) * np.fft.rfft(ir, size), size)[: len(x)]
    return y


wet_l, wet_r = reverb(L, seed=1), reverb(R, seed=2)
mixL = L + 0.32 * wet_l
mixR = R + 0.32 * wet_r


def master_eq(x):
    """High-pass below 35 Hz, ease the lows, add presence, tame the very top."""
    spec = np.fft.rfft(x)
    f = np.maximum(np.fft.rfftfreq(len(x), 1 / SR), 1)
    g = 1 / np.sqrt(1 + (35 / f) ** 8)
    g *= 10 ** (-4 / 20 / (1 + (f / 110) ** 2))  # low shelf, -4 dB
    g *= 10 ** (3.5 / 20 * np.exp(-0.5 * (np.log2(f / 3000) / 1.0) ** 2))  # presence
    g *= 10 ** (-3 / 20 / (1 + (9000 / f) ** 2))  # high shelf, -3 dB
    return np.fft.irfft(spec * g, len(x))


mixL, mixR = master_eq(mixL), master_eq(mixR)

# Fade the final second and a half; gentle saturation; normalize.
fade = np.ones(N)
k = int(1.6 * SR)
fade[-k:] = np.cos(np.linspace(0, np.pi / 2, k)) ** 2
fade[: int(0.05 * SR)] = np.linspace(0, 1, int(0.05 * SR))
mixL *= fade
mixR *= fade
peak = max(np.abs(mixL).max(), np.abs(mixR).max())
mixL = np.tanh(1.2 * mixL / peak) / np.tanh(1.2)
mixR = np.tanh(1.2 * mixR / peak) / np.tanh(1.2)
mixL *= 0.89
mixR *= 0.89

out = Path(__file__).resolve().parent / 'out' / 'music.wav'
out.parent.mkdir(exist_ok=True)
pcm = (np.stack([mixL, mixR], axis=1) * 32767).astype('<i2')
with wave.open(str(out), 'wb') as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())
print('wrote', out, f'{len(pcm) / SR:.1f}s')
