/**
 * Son du véhicule à partir d'enregistrements réels sous licence libre (voir public/audio/manifest.json).
 * Moteur : boucles enregistrées à plusieurs régimes, fondu enchaîné et pitch selon le régime,
 * timbre selon la charge. S'y ajoutent crissement des pneus, vent et ambiance de ville.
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

    void this.load().catch((e) => console.warn('Audio indisponible :', e));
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
    if (!this.ready || this.muted) return;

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
    this.engineBus.gain.setTargetAtTime(0.42 + load * 0.38, t, 0.08);
    this.loadFilter.frequency.setTargetAtTime(900 + load * 4000 + rpm * 0.25, t, 0.08);

    const sp = Math.abs(s.speed);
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
