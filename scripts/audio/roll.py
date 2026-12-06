"""Boucle de roulement à partir de « Car on cobblestone.ogg » (domaine public, Commons).

Usage : python3 scripts/audio/roll.py <enregistrement>
Partie centrale du passage (niveau quasi constant), aplanie, bouclée par fondu enchaîné.
"""
import json, subprocess, sys
import numpy as np

SR = 32000
A, B, XF = 2.6, 5.8, 0.5


def main():
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', str(A), '-to', str(B), '-i', sys.argv[1], '-ac', '1', '-ar', str(SR),
                          '-af', 'highpass=f=120,lowpass=f=2400', '-f', 'f32le', '-'], capture_output=True, check=True).stdout
    y = np.frombuffer(raw, np.float32).astype(np.float64)
    # Aplanit l'enveloppe (approche puis éloignement de la voiture).
    n = int(0.25 * SR)
    env = np.sqrt(np.convolve(y ** 2, np.ones(n) / n, 'same')) + 1e-6
    y = y / env * np.median(env)
    nx = int(XF * SR)
    r = np.linspace(0, 1, nx)
    out = y[nx:].copy()
    out[-nx:] = out[-nx:] * np.cos(r * np.pi / 2) + y[:nx] * np.sin(r * np.pi / 2)
    out = np.concatenate([out[-nx:], out[:-nx]])  # le raccord est au milieu, la boucle reste continue
    out *= 0.14 / np.sqrt(np.mean(out ** 2))
    out = np.clip(out, -0.95, 0.95)
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', '-', '-c:a', 'flac',
                    '-sample_fmt', 's16', 'public/audio/roll.flac'], input=out.astype(np.float32).tobytes(), check=True)
    m = json.load(open('public/audio/manifest.json'))
    m['roll'] = 'roll.flac'
    json.dump(m, open('public/audio/manifest.json', 'w'), indent=1, ensure_ascii=False)


if __name__ == '__main__':
    main()
