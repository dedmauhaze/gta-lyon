"""Boucles moteur réalistes à partir d'accélérations à vide (« coups de gaz ») enregistrées.

Usage : python3 scripts/audio/sweep.py <enregistrement> [--plot fichier.png]

1. La raie d'allumage (4 cylindres : F = tr/min / 30) est suivie pas à pas depuis des points de
   départ lus sur le spectrogramme (SEGMENTS) : montée de régime = gaz ouverts (« en charge »),
   descente = pied levé (« hors charge »).
2. Pour chaque régime cible, on prélève tous les grains de deux cycles moteur dont le régime est
   proche (±6 %), on les ramène exactement à la hauteur cible (lecture à vitesse variable), puis on
   les enchaîne au hasard par addition-recouvrement synchronisée sur l'allumage. On obtient une boucle
   sans couture, juste en hauteur, qui garde les irrégularités naturelles d'un vrai moteur.
"""
import json, subprocess, sys
import numpy as np

SR = 32000
OUT = 'public/audio/'
HOP = 0.004
rng = np.random.default_rng(7)

# Hyundai i30 (Commons, CC BY 3.0). (début, fin, F de départ en Hz) ; le sens (montée/descente) classe le grain.
SEGMENTS = [
    (5.62, 11.2, 50.0),   # coups de gaz 1
    (13.02, 17.8, 42.0),  # coup de gaz 2 (jusqu'au rupteur)
]
# Ralenti stable : la raie est estimée sur le spectre moyen (le suivi pas à pas s'y égare).
IDLE = (0.3, 4.2)
TARGET = [1300, 1650, 2000, 2400, 2800, 3200, 3600, 4000, 4400, 4800, 5200, 5600, 6000]


def load(path):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).astype(np.float64)


def follow(x, t0, t1, f_start, n=2048):
    """Suit la raie pas à pas : somme harmonique (rangs 1-4) dans ±7 % de la valeur précédente."""
    N = n * 8
    fr = np.fft.rfftfreq(N, 1 / SR)
    w = np.hanning(n)
    t = np.arange(t0, t1, HOP)
    f = np.empty(len(t)); r = np.empty(len(t))
    cur = f_start
    for k, tk in enumerate(t):
        i = int(tk * SR) - n // 2
        seg = x[max(i, 0):max(i, 0) + n]
        S = np.abs(np.fft.rfft(seg * w[:len(seg)], N))
        c = cur * np.linspace(0.93, 1.07, 141)
        sc = sum(np.interp(c * h, fr, S) / h ** 0.3 for h in (1, 2, 3, 4))
        j = int(np.argmax(sc))
        cur = float(c[j])
        f[k] = cur
        r[k] = np.sqrt(np.mean(seg ** 2))
    ker = np.hanning(15); ker /= ker.sum()
    f = np.convolve(np.pad(f, 7, mode='edge'), ker, 'valid')
    return t, f, r


def phase_map(t, f):
    """Nombre d'allumages cumulés en fonction du temps."""
    return np.concatenate([[0], np.cumsum((f[1:] + f[:-1]) / 2 * np.diff(t))])


def grain(x, t, c, n0, F, firings=8):
    """Grain de `firings` allumages à partir de l'allumage n0, ramené à F Hz (longueur fixe)."""
    L = int(round(firings / F * SR))
    cc = n0 + np.arange(L) * firings / L
    tt = np.interp(cc, c, t)
    return np.interp(tt * SR, np.arange(len(x)), x)


def granular(x, tracks, F, kind, seconds=1.4, tol=0.06):
    cands = []
    for t, f, c, slope in tracks:
        for n0 in range(0, int(c[-1]) - 9):
            k = np.searchsorted(c, n0 + 4)
            if k >= len(f): break
            if abs(f[k] / F - 1) > tol: continue
            s = slope[k]
            if (kind == 'on' and s < 8) or (kind == 'off' and s > -8): continue
            cands.append((t, c, n0, abs(f[k] / F - 1)))
    # Écarte les grains trop faibles (silences, bascule du micro) : ils feraient des trous.
    if cands:
        e = np.array([np.sqrt(np.mean(grain(x, t, c, n0, F) ** 2)) for t, c, n0, _ in cands])
        cands = [g for g, v in zip(cands, e) if v > 0.4 * np.median(e)]
    if len(cands) < 3:
        return None, len(cands)
    hop = int(round(4 / F * SR))  # un cycle moteur
    L = hop * max(4, int(round(seconds * F / 4)))
    out = np.zeros(L); wsum = np.zeros(L)
    pos = 0; last = None
    while pos < L:
        i = int(rng.integers(len(cands)))
        if i == last and len(cands) > 1: continue
        last = i
        t, c, n0, _ = cands[i]
        g = grain(x, t, c, n0, F)
        g = g[:2 * hop]
        if len(g) < 2 * hop: g = np.pad(g, (0, 2 * hop - len(g)))
        win = np.hanning(2 * hop)
        g = (g - g.mean()) * win
        # Recalage fin sur l'allumage déjà présent (±1/2 période d'allumage).
        half = hop // 8
        idx = (pos + np.arange(2 * hop)) % L
        if pos > 0:
            best, bd = -1e18, 0
            for d in range(-half, half + 1, 2):
                v = np.dot(np.roll(g, d)[: hop], out[idx[: hop]])
                if v > best: best, bd = v, d
            g = np.roll(g, bd)
        np.add.at(out, idx, g)
        np.add.at(wsum, idx, win)
        pos += hop
    return out / np.maximum(wsum, 1e-3), len(cands)


def write(y, name, rms=0.16):
    y = y - y.mean()
    y *= min(rms / np.sqrt(np.mean(y ** 2)), 0.95 / np.abs(y).max())
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', '-',
                    '-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '8', OUT + name],
                   input=y.astype(np.float32).tobytes(), check=True)


def main():
    x = load(sys.argv[1])
    x = x - np.convolve(x, np.ones(64) / 64, 'same')  # retire l'infra-grave (vent, manipulation)
    tracks = []
    for a, b, f0 in SEGMENTS:
        t, f, r = follow(x, a, b, f0)
        slope = np.gradient(f, t)
        tracks.append((t, f, phase_map(t, f), slope))
    if '--plot' in sys.argv:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        n = 4096; hop = int(SR * 0.01); w = np.hanning(n); xs = x[:int(27 * SR)]
        S = np.array([np.abs(np.fft.rfft(xs[i:i + n] * w)) for i in range(0, len(xs) - n, hop)]).T
        fr = np.fft.rfftfreq(n, 1 / SR); k = fr < 450
        S = 20 * np.log10(S[k] + 1e-6)
        plt.figure(figsize=(22, 6)); plt.imshow(S, origin='lower', aspect='auto', extent=[0, S.shape[1] * hop / SR, 0, 450], vmin=S.max() - 60, cmap='magma')
        for t, f, c, s in tracks: plt.plot(t, f, 'c', lw=1)
        plt.savefig(sys.argv[sys.argv.index('--plot') + 1], dpi=60)
        return
    # Ralenti : boucle longue tirée de l'enregistrement tel quel, aplatie.
    banks = {'on': [], 'off': []}
    a, b = IDLE
    seg = x[int(a * SR):int(b * SR)]
    N = 1 << 20
    S = np.abs(np.fft.rfft(seg * np.hanning(len(seg)), N)); fr = np.fft.rfftfreq(N, 1 / SR)
    cand = np.linspace(26, 38, 2000)
    F = float(cand[np.argmax(sum(np.interp(cand * h, fr, S) for h in range(1, 13)))])
    t = np.arange(a, b, HOP); f = np.full(len(t), F)
    loop, n = granular(x, [(t, f, phase_map(t, f), np.full(len(t), 10.0))], F, 'on', seconds=2.5, tol=0.08)
    write(loop, 'engine-idle.flac', 0.12)
    for b in banks: banks[b].append({'file': 'engine-idle.flac', 'rpm': round(F * 30)})
    print(f'ralenti {F * 30:.0f} tr/min, {n} grains')
    for kind in ('on', 'off'):
        for rpm in TARGET:
            loop, n = granular(x, tracks, rpm / 30, kind)
            if n < 12:  # peu de matière à ce régime : tolérance élargie pour varier les grains
                loop, n = granular(x, tracks, rpm / 30, kind, tol=0.1)
            if loop is None:
                print(f'{kind} {rpm}: trop peu de grains ({n})'); continue
            name = f'engine-{kind}-{rpm}.flac'
            write(loop, name, 0.16 if kind == 'on' else 0.13)
            banks[kind].append({'file': name, 'rpm': rpm})
            print(f'{name}: {n} grains, {len(loop) / SR:.2f} s')
    m = json.load(open(OUT + 'manifest.json'))
    m['engineOn'], m['engineOff'] = banks['on'], banks['off']
    json.dump(m, open(OUT + 'manifest.json', 'w'), indent=1, ensure_ascii=False)


if __name__ == '__main__':
    main()
