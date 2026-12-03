/**
 * Son du véhicule à partir d'enregistrements réels sous licence libre (voir public/audio/manifest.json).
 * Moteur : boucles enregistrées à plusieurs régimes, fondu enchaîné et pitch selon le régime,
 * timbre selon la charge. Ambiance de ville enregistrée. Vent, roulement et crissement des pneus
 * sont du bruit filtré (aucun enregistrement libre satisfaisant), sauf si le manifeste en fournit.
 */

interface EngineSample { file: string; rpm: number }
interface Manifest {
  engine: EngineSample[];
  tyres?: string;
  wind?: string;
  city?: string;
}

/** Volume général prudent ; un compresseur évite tout pic. */
const MASTER = 0.45;
const BASE = `${import.meta.env.BASE_URL}audio/`;

interface Layer { src: AudioBufferSourceNode; gain: GainNode; rpm: number }

export interface AudioState {
  rpm: number;
  throttle: number; // -1..1
  speed: number; // m/s
  slip: number; // 0..1, glisse des pneus
}

export class EngineAudio {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private engineBus!: GainNode;
  private loadFilter!: BiquadFilterNode;
  private engine: Layer[] = [];
  private tyres: Layer | null = null;
  private wind: Layer | null = null;
  private city: Layer | null = null;
  private squeal: { gain: GainNode; band: BiquadFilterNode } | null = null;
  private rush: { gain: GainNode; band: BiquadFilterNode } | null = null;
  private ready = false;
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
    this.loadFilter.frequency.value = 2500;
    this.loadFilter.Q.value = 0.5;
    this.engineBus = ctx.createGain();
    this.engineBus.connect(this.loadFilter).connect(this.master);

    this.noiseLayers();
    void this.load().catch((e) => console.warn('Audio indisponible :', e));
  }

  /** Bruit rose (2 s, bouclé) filtré : souffle d'air/roulement et crissement de pneus. */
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
    const make = (type: BiquadFilterType, f: number, q: number) => {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const band = ctx.createBiquadFilter();
      band.type = type;
      band.frequency.value = f;
      band.Q.value = q;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      src.connect(band).connect(gain).connect(this.master);
      src.start(0, Math.random() * 2);
      return { gain, band };
    };
    this.rush = make('lowpass', 400, 0.3);
    // Crissement : bande étroite et résonante autour de 1 kHz, légèrement modulée.
    this.squeal = make('bandpass', 1050, 14);
  }

  private async buffer(file: string): Promise<AudioBuffer> {
    const res = await fetch(BASE + file);
    if (!res.ok) throw new Error(`${file} : HTTP ${res.status}`);
    return this.ctx!.decodeAudioData(await res.arrayBuffer());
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

  private async load() {
    const res = await fetch(BASE + 'manifest.json');
    if (!res.ok) throw new Error(`manifest : HTTP ${res.status}`);
    const m = (await res.json()) as Manifest;
    const samples = [...m.engine].sort((a, b) => a.rpm - b.rpm);
    const bufs = await Promise.all(samples.map((s) => this.buffer(s.file)));
    this.engine = bufs.map((b, i) => this.loop(b, this.engineBus, samples[i].rpm));
    const opt = async (f?: string) => (f ? this.loop(await this.buffer(f), this.master) : null);
    [this.tyres, this.wind, this.city] = await Promise.all([opt(m.tyres), opt(m.wind), opt(m.city)]);
    this.ready = true;
  }

  update(s: AudioState) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime;
    this.master.gain.setTargetAtTime(this.muted ? 0 : MASTER, t, 0.15);
    if (this.muted) return;
    if (this.ready) this.updateEngine(s, t);
    this.updateNoise(s, t);
  }

  private updateEngine(s: AudioState, t: number) {
    // Moteur : on choisit les deux enregistrements qui encadrent le régime et on fond (puissance constante).
    const L = this.engine;
    const rpm = Math.max(600, s.rpm);
    let i = 0;
    while (i < L.length - 2 && rpm > L[i + 1].rpm) i++;
    const a = L[i], b = L[Math.min(i + 1, L.length - 1)];
    const k = a === b ? 0 : Math.min(1, Math.max(0, (rpm - a.rpm) / (b.rpm - a.rpm)));
    for (const l of L) {
      const w = l === a ? Math.cos(k * Math.PI / 2) : l === b ? Math.sin(k * Math.PI / 2) : 0;
      l.gain.gain.setTargetAtTime(w, t, 0.04);
      l.src.playbackRate.setTargetAtTime(Math.min(2.2, Math.max(0.45, rpm / l.rpm)), t, 0.03);
    }
    // Charge : sous accélération le son est plus ouvert et plus fort ; au lâcher il s'étouffe.
    const load = Math.abs(s.throttle);
    this.engineBus.gain.setTargetAtTime(0.32 + load * 0.33 + Math.min(1, rpm / 6800) * 0.25, t, 0.08);
    this.loadFilter.frequency.setTargetAtTime(900 + load * 4000 + rpm * 0.25, t, 0.08);
  }

  private updateNoise(s: AudioState, t: number) {
    const sp = Math.abs(s.speed);
    if (this.squeal && !this.tyres) {
      const g = s.slip * Math.min(1, sp / 6);
      this.squeal.gain.gain.setTargetAtTime(g * 0.9, t, 0.06);
      this.squeal.band.frequency.setTargetAtTime(900 + s.slip * 350 + Math.sin(t * 23) * 40, t, 0.05);
    }
    if (this.rush && !this.wind) {
      const v = Math.min(1, sp / 45);
      this.rush.gain.gain.setTargetAtTime(v * v * 0.7 + v * 0.08, t, 0.25);
      this.rush.band.frequency.setTargetAtTime(250 + v * 1400, t, 0.3);
    }
    if (this.tyres) {
      const g = s.slip * Math.min(1, sp / 6);
      this.tyres.gain.gain.setTargetAtTime(g * 0.5, t, 0.05);
      this.tyres.src.playbackRate.setTargetAtTime(0.85 + s.slip * 0.25, t, 0.1);
    }
    if (this.wind) {
      const v = Math.min(1, sp / 50);
      this.wind.gain.gain.setTargetAtTime(v * v * 0.5, t, 0.2);
      this.wind.src.playbackRate.setTargetAtTime(0.8 + v * 0.4, t, 0.3);
    }
    this.city?.gain.gain.setTargetAtTime(0.18, t, 0.5);
  }

  toggleMute() { this.muted = !this.muted; }
}
