/**
 * Son du véhicule à partir d'enregistrements réels sous licence libre (voir public/audio/CREDITS.md).
 *
 * Moteur : deux jeux de boucles recomposées à partir de coups de gaz enregistrés (scripts/audio/sweep.py), « en charge »
 * (accélération) et « hors charge » (lâcher de pédale, frein moteur), chacun à plusieurs régimes.
 * On fond les deux boucles qui encadrent le régime, et les deux jeux selon la charge ; coupure brève
 * de charge aux passages de rapports, rupteur. Ambiance de ville et roulement enregistrés.
 * Chocs : enregistrements de coups sur du métal et de verre brisé, joués plus graves pour l'échelle
 * d'une caisse, sur un impact sourd synthétisé. Crissement des pneus enregistré (OpenGameArt), synthétisé en secours
 * si le manifeste ne le fournit pas. Souffle d'air synthétisé.
 */

interface EngineSample { file: string; rpm: number }
interface Manifest {
  engineOn?: EngineSample[];
  engineOff?: EngineSample[];
  engine?: EngineSample[]; // ancien format : un seul jeu
  tyres?: string;
  wind?: string;
  roll?: string;
  city?: string;
  /** Sons ponctuels de choc (tôle) et de bris de verre, tirés au hasard. */
  impact?: string[];
  glass?: string[];
}

/** Volume général prudent ; un compresseur évite tout pic. */
const MASTER = 0.45;
const BASE = `${import.meta.env.BASE_URL}audio/`;

interface Layer { src: AudioBufferSourceNode; gain: GainNode; rpm: number }
interface Vec3 { x: number; y: number; z: number }

export interface AudioState {
  rpm: number;
  throttle: number; // -1..1
  speed: number; // m/s, signé (avant > 0)
  slip: number; // 0..1, glisse des pneus
  load?: number; // 0..1, charge moteur (accélérateur filtré)
  gear?: number; // rapport engagé
  velocity?: Vec3; // m/s, monde : sert à détecter les chocs
  position?: Vec3; // pour ignorer les téléportations (R)
  volume?: number; // 0..1, atténuation (joueur à pied, loin de la voiture)
}

/** Jeu de boucles moteur : fondu à puissance constante entre les deux régimes voisins. */
class Bank {
  layers: Layer[] = [];
  constructor(readonly bus: GainNode) {}

  update(rpm: number, t: number) {
    const L = this.layers;
    if (!L.length) return;
    let i = 0;
    while (i < L.length - 2 && rpm > L[i + 1].rpm) i++;
    const a = L[i], b = L[Math.min(i + 1, L.length - 1)];
    // Fondu en échelle logarithmique (hauteur perçue) ; chaque boucle reste exactement au régime
    // demandé : sans cela, deux boucles à des hauteurs différentes se superposent (son « faux »).
    const k = a === b ? 0 : Math.min(1, Math.max(0, Math.log(rpm / a.rpm) / Math.log(b.rpm / a.rpm)));
    for (const l of L) {
      const w = l === a ? Math.cos(k * Math.PI / 2) : l === b ? Math.sin(k * Math.PI / 2) : 0;
      l.gain.gain.setTargetAtTime(w, t, 0.03);
      l.src.playbackRate.setTargetAtTime(Math.min(3, Math.max(0.35, rpm / l.rpm)), t, 0.02);
    }
  }
}

export class EngineAudio {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private engineBus!: GainNode;
  private loadFilter!: BiquadFilterNode;
  private on!: Bank;
  private off!: Bank;
  private noise!: AudioBuffer;
  private tyres: Layer | null = null;
  private wind: Layer | null = null;
  private city: Layer | null = null;
  private roll: Layer | null = null;
  private hits: AudioBuffer[] = [];
  private glass: AudioBuffer[] = [];
  private squeal: { gain: GainNode; bands: BiquadFilterNode[] } | null = null;
  private rush: { gain: GainNode; band: BiquadFilterNode } | null = null;
  private rumble: { gain: GainNode; band: BiquadFilterNode } | null = null;
  private ready = false;
  // Suivi pour les passages de rapports et les chocs.
  private lastT = 0;
  private lastGear = 1;
  private shiftUntil = 0;
  private lastVel: Vec3 | null = null;
  private lastPos: Vec3 | null = null;
  private impactAt = 0;
  /** Coupé par défaut : la touche M active le son. */
  muted = true;

  /** Doit être appelé suite à une interaction utilisateur (politique d'autoplay). */
  start() {
    if (this.ctx) { void this.ctx.resume(); return; }
    let ctx: AudioContext;
    try { ctx = new AudioContext(); } catch { return; }
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.ratio.value = 6;
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.master.connect(comp).connect(ctx.destination);

    this.loadFilter = ctx.createBiquadFilter();
    this.loadFilter.type = 'lowpass';
    this.loadFilter.frequency.value = 3000;
    this.loadFilter.Q.value = 0.5;
    this.engineBus = ctx.createGain();
    this.engineBus.connect(this.loadFilter).connect(this.master);
    const bank = () => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(this.engineBus);
      return new Bank(g);
    };
    this.on = bank();
    this.off = bank();

    this.noiseLayers();
    void this.load().catch((e) => console.warn('Audio indisponible :', e));
  }

  /** Bruit rose (2 s, bouclé) filtré : souffle d'air, roulement, crissement de pneus. */
  private noiseLayers() {
    const ctx = this.ctx!;
    const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.099;
      b1 = 0.963 * b1 + w * 0.2965;
      b2 = 0.57 * b2 + w * 1.0527;
      d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2;
    }
    this.noise = buf;
    const source = () => {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.start(0, Math.random() * 2);
      return src;
    };
    const make = (type: BiquadFilterType, f: number, q: number) => {
      const band = ctx.createBiquadFilter();
      band.type = type;
      band.frequency.value = f;
      band.Q.value = q;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      source().connect(band).connect(gain).connect(this.master);
      return { gain, band };
    };
    this.rush = make('lowpass', 400, 0.3);
    this.rumble = make('lowpass', 140, 0.7);
    // Crissement : la gomme « colle-glisse » sur le bitume. Résonances de la bande de roulement
    // dont la hauteur et l'intensité fluctuent au hasard (bruit très lent), plus un frottement large.
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(this.master);
    const wobble = (hz: number, depth: number) => {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = hz;
      const g = ctx.createGain();
      g.gain.value = depth;
      source().connect(lp).connect(g);
      return g;
    };
    const chatter = ctx.createGain(); // amplitude irrégulière (à-coups d'adhérence)
    chatter.gain.value = 0.6;
    wobble(9, 1.6).connect(chatter.gain);
    chatter.connect(gain);
    const src = source();
    const bands = [1, 1.52, 2.4].map((m, i) => {
      const b = ctx.createBiquadFilter();
      b.type = 'bandpass';
      b.frequency.value = 900 * m;
      b.Q.value = 9 - i * 2;
      wobble(4 + i * 1.5, 55 * m).connect(b.frequency);
      const g = ctx.createGain();
      g.gain.value = [1, 0.55, 0.3][i];
      src.connect(b).connect(g).connect(chatter);
      return b;
    });
    const scrub = ctx.createBiquadFilter();
    scrub.type = 'bandpass';
    scrub.frequency.value = 2600;
    scrub.Q.value = 0.9;
    const sg = ctx.createGain();
    sg.gain.value = 0.25;
    source().connect(scrub).connect(sg).connect(chatter);
    this.squeal = { gain, bands };
  }

  private buffers = new Map<string, Promise<AudioBuffer>>();
  private buffer(file: string): Promise<AudioBuffer> {
    let p = this.buffers.get(file);
    if (!p) {
      p = fetch(BASE + file).then(async (res) => {
        if (!res.ok) throw new Error(`${file} : HTTP ${res.status}`);
        return this.ctx!.decodeAudioData(await res.arrayBuffer());
      });
      this.buffers.set(file, p);
    }
    return p;
  }

  private loop(buf: AudioBuffer, dest: AudioNode, rpm = 0): Layer {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    src.connect(gain).connect(dest);
    // Départ décalé aléatoirement pour éviter que les couches ne battent en phase.
    src.start(0, Math.random() * buf.duration);
    return { src, gain, rpm };
  }

  private async fill(bank: Bank, samples: EngineSample[]) {
    const s = [...samples].sort((a, b) => a.rpm - b.rpm);
    const bufs = await Promise.all(s.map((x) => this.buffer(x.file)));
    bank.layers = bufs.map((b, i) => this.loop(b, bank.bus, s[i].rpm));
  }

  private async load() {
    const res = await fetch(BASE + 'manifest.json');
    if (!res.ok) throw new Error(`manifest : HTTP ${res.status}`);
    const m = (await res.json()) as Manifest;
    const onSet = m.engineOn ?? m.engine ?? [];
    await Promise.all([this.fill(this.on, onSet), this.fill(this.off, m.engineOff ?? onSet)]);
    const opt = async (f?: string) => (f ? this.loop(await this.buffer(f), this.master) : null);
    [this.tyres, this.wind, this.roll, this.city] = await Promise.all([opt(m.tyres), opt(m.wind), opt(m.roll), opt(m.city)]);
    // Les chocs sont facultatifs : un fichier manquant ne doit pas couper tout le son.
    const shots = (files: string[] = []) => Promise.all(files.map((f) => this.buffer(f).catch(() => null)))
      .then((b) => b.filter((x): x is AudioBuffer => !!x));
    [this.hits, this.glass] = await Promise.all([shots(m.impact), shots(m.glass)]);
    this.ready = true;
  }

  update(s: AudioState) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    const dt = t - this.lastT;
    this.lastT = t;
    this.master.gain.setTargetAtTime(this.muted ? 0 : MASTER * (s.volume ?? 1), t, 0.15);
    this.detectImpact(s, t, dt);
    if (this.muted) return;
    if (this.ready) this.updateEngine(s, t);
    this.updateNoise(s, t);
  }

  private updateEngine(s: AudioState, t: number) {
    const rpm = Math.max(700, s.rpm);
    // Charge : fournie par la boîte (accélérateur filtré), sinon déduite de l'accélérateur.
    let load = s.load ?? (s.throttle > 0 ? s.throttle : s.speed < 0.8 ? -s.throttle : 0);
    // Passage montant sous charge : coupure brève de l'injection, comme une vraie boîte.
    const gear = s.gear ?? 1;
    if (gear > this.lastGear && load > 0.2) this.shiftUntil = t + 0.16;
    this.lastGear = gear;
    if (t < this.shiftUntil) load *= 0.1;
    // Rupteur : coupures rapides de l'allumage en butée de régime.
    if (rpm > 6150 && load > 0.5 && Math.floor(t * 11) % 2 === 0) load *= 0.2;

    this.on.update(rpm, t);
    this.off.update(rpm, t);
    // Au ralenti, les deux jeux jouent la même boucle : seule la charge à régime élevé les distingue.
    this.on.bus.gain.setTargetAtTime(Math.sin(load * Math.PI / 2), t, load > 0.5 ? 0.025 : 0.06);
    this.off.bus.gain.setTargetAtTime(Math.cos(load * Math.PI / 2) * 0.45, t, 0.06);
    const r = Math.min(1, rpm / 6500);
    this.engineBus.gain.setTargetAtTime(0.5 + r * 0.35, t, 0.08);
    this.loadFilter.frequency.setTargetAtTime(1600 + load * 3200 + rpm * 0.4, t, 0.08);
  }

  private updateNoise(s: AudioState, t: number) {
    const sp = Math.abs(s.speed);
    const v = Math.min(1, sp / 45);
    if (this.squeal && !this.tyres) {
      // Seuil progressif : une légère dérive ne crisse presque pas, une vraie glisse oui.
      const g = Math.max(0, s.slip - 0.08) ** 1.3 * Math.min(1, sp / 5);
      this.squeal.gain.gain.setTargetAtTime(g * 1.1, t, 0.06);
      const f = 820 + s.slip * 220 + v * 90;
      this.squeal.bands.forEach((b, i) => b.frequency.setTargetAtTime(f * [1, 1.52, 2.4][i], t, 0.08));
    }
    if (this.rush && !this.wind) {
      this.rush.gain.gain.setTargetAtTime(v * v * 0.6 + v * 0.06, t, 0.25);
      this.rush.band.frequency.setTargetAtTime(250 + v * 1300, t, 0.3);
    }
    // Roulement des pneus sur la chaussée : grondement grave proportionnel à la vitesse.
    this.rumble?.gain.gain.setTargetAtTime(Math.min(1, sp / 25) * (this.roll ? 0.25 : 0.5), t, 0.2);
    this.rumble?.band.frequency.setTargetAtTime(90 + v * 140, t, 0.3);
    if (this.roll) {
      this.roll.gain.gain.setTargetAtTime(Math.min(1, sp / 22) ** 1.5 * 0.3, t, 0.2);
      this.roll.src.playbackRate.setTargetAtTime(0.7 + v * 0.6, t, 0.3);
    }
    if (this.tyres) {
      // Crissement enregistré : seuil progressif (une légère dérive reste quasi muette), un peu plus
      // aigu et plus fort quand la glisse augmente.
      const g = Math.max(0, s.slip - 0.08) ** 1.2 * Math.min(1, sp / 6);
      this.tyres.gain.gain.setTargetAtTime(g * 0.6, t, 0.06);
      this.tyres.src.playbackRate.setTargetAtTime(0.9 + s.slip * 0.15 + v * 0.05, t, 0.1);
    }
    if (this.wind) {
      this.wind.gain.gain.setTargetAtTime(v * v * 0.5, t, 0.2);
      this.wind.src.playbackRate.setTargetAtTime(0.8 + v * 0.4, t, 0.3);
    }
    this.city?.gain.gain.setTargetAtTime(0.18, t, 0.5);
  }

  /** Choc : décélération brutale de la caisse (hors téléportation). */
  private detectImpact(s: AudioState, t: number, dt: number) {
    const v = s.velocity, p = s.position;
    const lv = this.lastVel, lp = this.lastPos;
    this.lastVel = v ? { ...v } : null;
    this.lastPos = p ? { ...p } : null;
    if (!v || !lv || dt <= 0 || dt > 0.1) return;
    if (p && lp && Math.hypot(p.x - lp.x, p.y - lp.y, p.z - lp.z) > 6) return;
    const acc = Math.hypot(v.x - lv.x, v.y - lv.y, v.z - lv.z) / dt;
    if (acc < 40 || t - this.impactAt < 0.3) return;
    this.impactAt = t;
    if (!this.muted) this.impact(Math.min(1, (acc - 40) / 140));
  }

  /** Joue un son ponctuel enregistré, transposé (rate < 1 : plus grave, plus « lourd »). */
  private shot(buf: AudioBuffer, gain: number, rate: number, dest: AudioNode) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(g).connect(dest);
    src.start();
  }

  /** Choc : tôle et verre enregistrés si disponibles, sinon bruit filtré ; impact sourd synthétisé dessous. */
  private impact(strength: number) {
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const out = ctx.createGain();
    out.gain.value = 0.25 + strength * 0.55;
    out.connect(this.master);
    const pick = (a: AudioBuffer[]) => a[Math.floor(Math.random() * a.length)];
    if (this.hits.length) {
      // Coups sur du métal joués 1,5 à 2 fois plus graves : échelle d'une caisse de voiture.
      this.shot(pick(this.hits), 0.9, 0.5 + Math.random() * 0.15, out);
      if (strength > 0.35) this.shot(pick(this.hits), 0.6, 0.62 + Math.random() * 0.15, out);
      if (strength > 0.6 && this.glass.length) this.shot(pick(this.glass), 0.35 * strength, 0.9 + Math.random() * 0.15, out);
      this.thump(out, t);
      return;
    }
    const burst = (type: BiquadFilterType, f: number, q: number, level: number, decay: number) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      const fl = ctx.createBiquadFilter();
      fl.type = type;
      fl.frequency.value = f;
      fl.Q.value = q;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + 0.003);
      g.gain.setTargetAtTime(0, t + 0.003, decay / 4);
      src.connect(fl).connect(g).connect(out);
      src.start(t, Math.random() * 1.5);
      src.stop(t + decay * 1.5);
    };
    burst('lowpass', 260, 0.8, 1.6, 0.35); // masse de la caisse
    burst('bandpass', 2300, 1.2, 0.5 * strength + 0.15, 0.12); // tôle froissée
    for (const f of [430, 1170, 2650]) burst('bandpass', f * (0.9 + Math.random() * 0.2), 35, 2.2, 0.45); // résonances
    this.thump(out, t);
  }

  /** Impact sourd : masse de la caisse. */
  private thump(out: AudioNode, t: number) {
    const ctx = this.ctx!;
    const thump = ctx.createOscillator();
    thump.frequency.setValueAtTime(70, t);
    thump.frequency.exponentialRampToValueAtTime(32, t + 0.18);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.9, t);
    tg.gain.setTargetAtTime(0, t, 0.05);
    thump.connect(tg).connect(out);
    thump.start(t);
    thump.stop(t + 0.4);
  }

  toggleMute() { this.muted = !this.muted; }
}
