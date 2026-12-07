/** Clavier + manette, valeurs lissées. */
export class Input {
  throttle = 0;
  steer = 0;
  handbrake = false;
  /** À pied : axes bruts (avant, gauche) et course (Maj). */
  forward = 0;
  left = 0;
  run = false;
  private padY = false;
  private keys = new Set<string>();
  private pressed = new Set<string>();

  constructor() {
    // Pas de menu contextuel du navigateur pendant le jeu (clic droit).
    window.addEventListener('contextmenu', (e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); });
    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement) return;
      // Raccourcis : la lettre réellement tapée (AZERTY : M est sur la touche « ; » d'un QWERTY) ;
      // conduite : position physique (e.code), pour que ZQSD et WASD marchent tous deux.
      if (!this.keys.has(e.code)) this.pressed.add(/^[a-z]$/i.test(e.key) ? `Key${e.key.toUpperCase()}` : e.code.startsWith('Key') ? `Char${e.key}` : e.code);
      this.keys.add(e.code);
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'Tab'].includes(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
  }

  /** Touche appuyée depuis la dernière frame (consommée). */
  hit(code: string): boolean {
    const had = this.pressed.has(code);
    this.pressed.delete(code);
    return had;
  }

  endFrame() {
    this.pressed.clear();
  }

  update(dt: number) {
    const k = this.keys;
    let thr = (k.has('KeyW') || k.has('KeyZ') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
    let st = (k.has('KeyA') || k.has('KeyQ') || k.has('ArrowLeft') ? 1 : 0) - (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0);
    let hb = k.has('Space');
    let fw = thr, lf = st, run = k.has('ShiftLeft') || k.has('ShiftRight');

    const pad = navigator.getGamepads?.().find((p) => p && p.connected);
    if (pad) {
      const ax = pad.axes[0] ?? 0;
      if (Math.abs(ax) > 0.12) st = -ax;
      const rt = pad.buttons[7]?.value ?? 0, lt = pad.buttons[6]?.value ?? 0;
      if (rt > 0.05 || lt > 0.05) thr = rt - lt;
      hb = hb || !!pad.buttons[0]?.pressed;
      const ay = pad.axes[1] ?? 0;
      if (Math.abs(ax) > 0.12 || Math.abs(ay) > 0.12) { lf = -ax; fw = -ay; }
      run = run || !!pad.buttons[1]?.pressed;
      // Bouton Y : monter / descendre de voiture.
      const y = !!pad.buttons[3]?.pressed;
      if (y && !this.padY) this.pressed.add('KeyE');
      this.padY = y;
    }
    // Montée progressive des gaz (clavier binaire → analogique).
    this.throttle += (thr - this.throttle) * Math.min(1, dt * (thr === 0 ? 10 : 5));
    if (Math.abs(this.throttle) < 0.01) this.throttle = 0;
    this.steer = st;
    this.handbrake = hb;
    this.forward = fw;
    this.left = lf;
    this.run = run;
  }
}
