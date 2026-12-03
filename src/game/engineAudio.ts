/** Son moteur synthétisé (Web Audio), aucun fichier audio. */
export class EngineAudio {
  private ctx: AudioContext | null = null;
  private osc: OscillatorNode[] = [];
  private gain!: GainNode;
  private filter!: BiquadFilterNode;
  /** Coupé par défaut : la touche M active le son. */
  muted = true;

  /** Doit être appelé suite à une interaction utilisateur (politique d'autoplay). */
  start() {
    if (this.ctx) { void this.ctx.resume(); return; }
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    this.filter = ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 600;
    this.filter.Q.value = 2;
    this.filter.connect(this.gain).connect(ctx.destination);
    for (const [type, mul, vol] of [['triangle', 1, 0.6], ['sine', 0.5, 0.5], ['sawtooth', 2, 0.08]] as const) {
      const o = ctx.createOscillator();
      o.type = type;
      const g = ctx.createGain();
      g.gain.value = vol;
      o.connect(g).connect(this.filter);
      o.start();
      (o as OscillatorNode & { mul: number }).mul = mul;
      this.osc.push(o);
    }
  }

  update(rpm: number, throttle: number) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const base = (rpm / 60) * 2; // 4 cylindres : 2 explosions par tour
    for (const o of this.osc) o.frequency.setTargetAtTime(base * (o as OscillatorNode & { mul: number }).mul, t, 0.05);
    this.filter.frequency.setTargetAtTime(220 + rpm * 0.08 + Math.abs(throttle) * 250, t, 0.08);
    this.gain.gain.setTargetAtTime(this.muted ? 0 : 0.012 + Math.abs(throttle) * 0.018, t, 0.1);
  }

  toggleMute() { this.muted = !this.muted; }
}
