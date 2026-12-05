"""Boucles moteur à partir d'un enregistrement embarqué (régime variable).

Usage : python3 scripts/audio/engine.py <enregistrement> [--report]

Le régime instantané est suivi sur la raie d'allumage (4 cylindres : f = tr/min / 30) en partant
d'indications manuelles lues sur le spectrogramme. Pour chaque régime cible, on choisit une fenêtre
proche, on « aplatit » la hauteur (lecture à vitesse variable) puis on boucle sur un nombre entier
de cycles moteur avec un fondu, ce qui donne des boucles sans couture et parfaitement accordées.
Deux jeux : en charge (accélération) et hors charge (décélération, frein moteur).
"""
import json, subprocess, sys
import numpy as np

SR = 22050
OUT = 'public/audio/'

# Plages exploitables de l'enregistrement Seat Ibiza (Commons), avec indications de raie (s, Hz).
SEGMENTS = [
    # en charge
    ('on', [(0.3, 120), (2.6, 122)]),
    ('on', [(18.6, 130), (22.0, 134), (25.0, 138)]),
    ('on', [(62.4, 124), (65.8, 150)]),
    ('on', [(72.4, 100), (78.0, 120), (82.0, 136), (84.8, 152)]),
    ('on', [(94.1, 118), (99.6, 157)]),
    ('on', [(100.6, 117), (113.0, 117)]),
    ('on', [(150.0, 122), (154.0, 116)]),
    # ralenti
    ('idle', [(168.8, 30.2), (172.8, 30.2)]),
    # hors charge (ou charge légère : niveau nettement plus bas)
    ('off', [(27.2, 101), (34.0, 96), (38.0, 90)]),
    ('off', [(136.4, 87), (143.0, 82)]),
    ('off', [(160.2, 105), (162.0, 101), (164.0, 96), (166.0, 88), (167.0, 75)]),
    ('off', [(88.8, 117), (90.0, 108), (91.0, 95), (92.0, 80), (92.6, 66)]),
    ('off', [(126.0, 96), (128.0, 88), (129.4, 80)]),
    ('off', [(182.2, 100), (184.0, 96), (186.0, 88), (188.0, 80), (189.0, 76)]),
]
TARGETS = {'on': [2900, 3200, 3450, 3750, 4050, 4350, 4600], 'off': [2200, 2500, 2800, 3050, 3350]}


def load(path):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).astype(np.float64)


def track(x, hint, hop=0.01, n=4096):
    """Fréquence d'allumage précise autour de l'indication (somme harmonique, ±12 %)."""
    ht = np.array([h[0] for h in hint]); hf = np.array([h[1] for h in hint])
    t = np.arange(ht[0], ht[-1], hop)
    N = n * 4; fr = np.fft.rfftfreq(N, 1 / SR); w = np.hanning(n)
    f0 = np.empty(len(t)); rms = np.empty(len(t))
    for k, tk in enumerate(t):
        i = int(tk * SR) - n // 2
        seg = x[max(i, 0):max(i, 0) + n]
        S = np.abs(np.fft.rfft(seg * w[:len(seg)], N))
        c = np.interp(tk, ht, hf) * np.linspace(0.88, 1.12, 240)
        sc = sum(np.interp(c * h, fr, S) for h in (1, 2, 3, 4))
        j = int(np.argmax(sc))
        if 0 < j < len(c) - 1:  # interpolation parabolique
            a, b, d = sc[j - 1], sc[j], sc[j + 1]
            j += 0.5 * (a - d) / (a - 2 * b + d + 1e-12)
        f0[k] = np.interp(j, np.arange(len(c)), c)
        rms[k] = np.sqrt(np.mean(seg ** 2))
    ker = np.hanning(9); ker /= ker.sum()
    f0 = np.convolve(np.pad(f0, 4, mode='edge'), ker, 'valid')
    return t, f0, rms


def flatten(x, t, f0, t0, t1, F):
    """Lecture à vitesse variable de [t0, t1] pour que la raie reste à F Hz."""
    m = (t >= t0) & (t <= t1)
    tt, ff = t[m], f0[m]
    u = np.concatenate([[0], np.cumsum((ff[1:] + ff[:-1]) / 2 * np.diff(tt))]) / F  # temps de sortie
    uk = np.arange(0, u[-1], 1 / SR)
    tk = np.interp(uk, u, tt)
    return np.interp(tk * SR, np.arange(len(x)), x)


def make_loop(y, F, xf=0.06):
    """Boucle sur un nombre entier de cycles moteur (2 tours = 4 allumages), raccord par corrélation."""
    cyc = 4 / F * SR
    ncyc = max(1, int((len(y) - xf * SR - cyc) // cyc))
    L = int(round(ncyc * cyc))
    nx = int(xf * SR)
    # Ajuste la fin (±1/4 cycle) pour que l'extrait suivant ressemble au début.
    head = y[:nx]
    best, bl = -1e9, L
    for d in range(-int(cyc / 4), int(cyc / 4)):
        if L + d + nx > len(y) or L + d < nx: continue
        c = np.dot(head, y[L + d:L + d + nx])
        if c > best: best, bl = c, L + d
    out = y[:bl].copy()
    tail = y[bl:bl + nx]
    r = np.linspace(0, 1, nx)
    out[:nx] = tail * np.cos(r * np.pi / 2) + out[:nx] * np.sin(r * np.pi / 2)
    return out


def write(y, name, rms=0.16):
    y = y - y.mean()
    y *= min(rms / np.sqrt(np.mean(y ** 2)), 0.95 / np.abs(y).max())
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', '-',
                    '-c:a', 'flac', '-sample_fmt', 's16', '-compression_level', '8', OUT + name],
                   input=y.astype(np.float32).tobytes(), check=True)


def pick(tracks, bank, F, win):
    """Fenêtre la plus proche du régime cible et au niveau le plus stable."""
    best = None
    n = int(win / 0.01)
    for kind, t, f, r in tracks:
        if kind != bank: continue
        for i in range(0, len(t) - n, 5):
            dev = np.abs(f[i:i + n] / F - 1)
            if dev.max() > (0.08 if bank == 'on' else 0.12): continue
            score = dev.mean() * 4 + np.ptp(20 * np.log10(r[i:i + n] + 1e-9)) * 0.01
            if best is None or score < best[0]:
                best = (score, t, f, t[i], t[i + n - 1])
    return best


def main():
    x = load(sys.argv[1])
    tracks = [(kind, *track(x, hint)) for kind, hint in SEGMENTS]
    if '--report' in sys.argv:
        for kind, t, f, r in tracks:
            print(kind, ' '.join(f'{tt:.1f}:{int(ff * 30)}/{20 * np.log10(rr + 1e-9):.0f}' for tt, ff, rr in zip(t[::25], f[::25], r[::25])))
        return
    banks = {'on': [], 'off': []}
    # Ralenti : commun aux deux jeux.
    kind, t, f, r = next(tr for tr in tracks if tr[0] == 'idle')
    F = float(np.median(f))
    idle = make_loop(flatten(x, t, f, t[0], t[-1], F), F)
    write(idle, 'engine-idle.flac')
    for b in banks: banks[b].append({'file': 'engine-idle.flac', 'rpm': round(F * 30)})
    for b, targets in TARGETS.items():
        for rpm in targets:
            F = rpm / 30
            best = None
            for win in ((2.0, 1.4, 1.0) if b == 'on' else (1.2, 0.9)):
                best = best or pick(tracks, b, F, win)
            if best is None:
                print('aucune fenêtre pour', b, rpm); continue
            _, t, f, t0, t1 = best
            loop = make_loop(flatten(x, t, f, t0, t1, F), F)
            name = f'engine-{b}-{rpm}.flac'
            write(loop, name)
            banks[b].append({'file': name, 'rpm': rpm})
            print(f'{name}: {t0:.2f}-{t1:.2f} s, {len(loop) / SR:.2f} s')
    m = json.load(open(OUT + 'manifest.json'))
    m.pop('engine', None)
    m['engineOn'], m['engineOff'] = banks['on'], banks['off']
    json.dump(m, open(OUT + 'manifest.json', 'w'), indent=1, ensure_ascii=False)


if __name__ == '__main__':
    main()
