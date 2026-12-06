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


def runs(x, tracks, F, kind, tol):
    """Passages continus où le régime reste proche de F, ramenés exactement à F (du plus long au plus court)."""
    out = []
    for t, f, c, slope in tracks:
        ok = np.abs(f / F - 1) <= tol
        if kind == 'on': ok &= slope > 8
        elif kind == 'off': ok &= slope < -8
        edges = np.flatnonzero(np.diff(np.concatenate([[0], ok.astype(int), [0]])))
        for i0, i1 in zip(edges[::2], edges[1::2]):
            n0, n1 = int(np.ceil(c[i0])), int(np.floor(c[i1 - 1]))
            if n1 - n0 < 16:  # au moins 4 cycles moteur
                continue
            g = grain(x, t, c, n0, F, firings=n1 - n0)
            if np.sqrt(np.mean(g ** 2)) > 1e-4:
                out.append(g)
    return sorted(out, key=len, reverse=True)


def splice(a, b, nx, search):
    """Raccorde b à la suite de a : recalage par corrélation puis fondu enchaîné à puissance constante."""
    head = a[-nx:]
    best, bd = -1e18, 0
    for d in range(0, search):
        if d + nx > len(b): break
        v = np.dot(head, b[d:d + nx]) / (np.linalg.norm(b[d:d + nx]) + 1e-9)
        if v > best: best, bd = v, d
    b = b[bd:]
    r = np.linspace(0, 1, nx)
    mid = head * np.cos(r * np.pi / 2) + b[:nx] * np.sin(r * np.pi / 2)
    return np.concatenate([a[:-nx], mid, b[nx:]])


def continuous(x, tracks, F, kind, seconds=1.6, tol=0.08):
    """Boucle « figée » au régime F à partir des passages enregistrés.

    Les passages continus proches de F sont accordés exactement à F puis mis bout à bout. On les relit
    ensuite par addition-recouvrement synchronisée (grains de deux cycles moteur, un cycle d'avance) en
    déplaçant le point de lecture d'un seul allumage par cycle, en aller-retour : deux grains voisins
    sont presque identiques, le son reste continu (pas de gargouillis) et la boucle se referme seule.
    """
    R = runs(x, tracks, F, kind, tol)
    if not R:
        return None, 0
    cyc = 4 / F * SR  # un cycle moteur (4 allumages), en échantillons
    nx = int(round(cyc))
    y = R[0]
    for r in R[1:4]:
        y = splice(y, r, nx, max(4, int(SR / F / 2)))
    fire = SR / F
    M = int((len(y) - 2 * cyc) / fire)  # positions de lecture possibles (en allumages)
    if M < 4:
        return None, len(R)
    path = list(range(M)) + list(range(M - 2, 0, -1))
    # Au moins `seconds` : on répète l'aller-retour si le matériau est court.
    while len(path) * cyc < seconds * SR * 0.7:
        path += path
    G = int(round(2 * cyc))
    win = np.hanning(G + 1)[:G]  # périodique : somme constante à 50 % de recouvrement
    L = int(round(len(path) * cyc))
    out = np.zeros(L)
    for k, pos in enumerate(path):
        o = int(round(pos * fire))
        g = y[o:o + G]
        if len(g) < G: g = np.pad(g, (0, G - len(g)))
        start = int(round(k * cyc))
        idx = (start + np.arange(G)) % L
        np.add.at(out, idx, g * win)
    return out, len(R)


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
    loop, n = continuous(x, [(t, f, phase_map(t, f), np.full(len(t), 10.0))], F, 'on', seconds=3.0)
    write(loop, 'engine-idle.flac', 0.12)
    for b in banks: banks[b].append({'file': 'engine-idle.flac', 'rpm': round(F * 30)})
    print(f'ralenti {F * 30:.0f} tr/min, {n} passage(s)')
    for kind in ('on', 'off'):
        for rpm in TARGET:
            loop, n = continuous(x, tracks, rpm / 30, kind)
            if loop is None:  # peu de matière : tolérance élargie
                loop, n = continuous(x, tracks, rpm / 30, kind, tol=0.14)
            if loop is None:
                print(f'{kind} {rpm}: aucun passage'); continue
            name = f'engine-{kind}-{rpm}.flac'
            write(loop, name, 0.16 if kind == 'on' else 0.13)
            banks[kind].append({'file': name, 'rpm': rpm})
            print(f'{name}: {n} passages, {len(loop) / SR:.2f} s')
    # Bas régime en charge : les coups de gaz montent trop vite pour fournir de la matière ; on reprend
    # les boucles hors charge correspondantes (le filtre de charge du jeu les éclaircit sous l'accélérateur).
    low = min((e['rpm'] for e in banks['on'] if e['file'] != 'engine-idle.flac'), default=0)
    banks['on'] += [e for e in banks['off'] if 1000 < e['rpm'] < low]
    banks['on'].sort(key=lambda e: e['rpm'])
    m = json.load(open(OUT + 'manifest.json'))
    m['engineOn'], m['engineOff'] = banks['on'], banks['off']
    json.dump(m, open(OUT + 'manifest.json', 'w'), indent=1, ensure_ascii=False)


if __name__ == '__main__':
    main()
