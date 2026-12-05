import * as THREE from 'three/webgpu';
import { lonLatToLocal } from '../geo.ts';
import { CHAPTERS, SECRETS, type Chapter } from './content.ts';

/** Repère à afficher sur les cartes (coordonnées monde). */
export interface MapMarker { x: number; z: number; kind: 'story' | 'secret' | 'hint'; label?: string }

interface Point { x: number; z: number; r: number }
interface Save { done: string[]; secrets: string[]; active: string | null; step: number }

const SAVE_KEY = 'missions-v1';
/** Vitesse maximale pour valider un arrêt (m/s) : on s'arrête dans le cercle, comme dans les jeux du genre. */
const STOP_SPEED = 30 / 3.6;
const SECRET_SPEED = 45 / 3.6;
/** Lancer un chapitre depuis son cercle demande un vrai arrêt, pour ne pas le déclencher en passant. */
const START_SPEED = 10 / 3.6;
const HINT_RADIUS = 160;
const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

const toPoint = (ll: [number, number], r = 30): Point => {
  const [x, z] = lonLatToLocal(ll[1], ll[0]);
  return { x, z, r };
};

function load(): Save {
  const empty: Save = { done: [], secrets: [], active: null, step: 0 };
  try {
    const s = JSON.parse(localStorage.getItem(SAVE_KEY) ?? 'null') as Partial<Save> | null;
    if (!s) return empty;
    return {
      done: Array.isArray(s.done) ? s.done.filter((id) => CHAPTERS.some((c) => c.id === id)) : [],
      secrets: Array.isArray(s.secrets) ? s.secrets.filter((id) => SECRETS.some((c) => c.id === id)) : [],
      active: CHAPTERS.some((c) => c.id === s.active) ? s.active! : null,
      step: Number.isInteger(s.step) ? s.step! : 0,
    };
  } catch { return empty; }
}

export interface MissionHooks {
  /** Hauteur du sol sous (x, z), ou null si la tuile n'est pas encore chargée. */
  ground: (x: number, z: number) => number | null;
  /** Place (ou retire) le repère GPS. */
  setWaypoint: (p: { x: number; z: number } | null) => void;
}

/**
 * Missions : chapitres d'histoire de Lyon (suite d'arrêts guidés au GPS) et lieux secrets
 * découverts en passant à proximité. Progression gardée dans le navigateur.
 */
export class Missions {
  readonly group = new THREE.Group();
  private save = load();
  private stops = new Map<string, Point[]>(CHAPTERS.map((c) => [c.id, c.stops.map((s) => toPoint(s.at, s.r))]));
  private secretPts = new Map<string, Point>(SECRETS.map((s) => [s.id, toPoint(s.at, s.r ?? 25)]));
  private beams: { mesh: THREE.Group; key: string; y: number | null; retry: number }[] = [];
  private beamMat: THREE.MeshBasicNodeMaterial;
  private ringMat: THREE.MeshBasicNodeMaterial;
  private time = 0;
  private player = { x: 0, z: 0 };
  private hint: { x: number; z: number } | null = null;
  /** Chapitre dont on traverse le cercle de départ sans s'arrêter. */
  private startHint: Chapter | null = null;
  /** Durée restante du rappel « touche J » affiché au démarrage. */
  private tip = 0;

  private objEl: HTMLDivElement;
  private cardEl: HTMLDivElement;
  private journalEl: HTMLDivElement;
  private cardAt: { x: number; z: number } | null = null;
  private resetArmed = 0;

  constructor(parent: HTMLElement, private hooks: MissionHooks) {
    this.beamMat = new THREE.MeshBasicNodeMaterial({
      map: gradientTexture(), color: 0xffc94a, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
    });
    this.ringMat = new THREE.MeshBasicNodeMaterial({
      color: 0xffc94a, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide, fog: false,
    });

    this.objEl = el('div', 'mission-obj');
    this.objEl.hidden = true;
    this.cardEl = el('div', 'mission-card');
    this.cardEl.hidden = true;
    this.cardEl.setAttribute('role', 'dialog');
    this.cardEl.setAttribute('aria-live', 'polite');
    this.journalEl = el('div', 'journal');
    this.journalEl.hidden = true;
    this.journalEl.setAttribute('role', 'dialog');
    this.journalEl.setAttribute('aria-label', 'Journal des missions');
    parent.append(this.objEl, this.cardEl, this.journalEl);

    this.cardEl.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('button')) this.closeCard(); });
    this.journalEl.addEventListener('click', (e) => this.onJournalClick(e));
  }

  get active(): Chapter | null { return CHAPTERS.find((c) => c.id === this.save.active) ?? null; }
  get journalOpen() { return !this.journalEl.hidden; }
  get cardOpen() { return !this.cardEl.hidden; }

  /** Objectif courant (arrêt du chapitre en cours). */
  private target(): Point | null {
    const c = this.active;
    return c ? this.stops.get(c.id)![this.save.step] ?? null : null;
  }

  /** Reprend le guidage après un rechargement de la page. */
  resume() {
    const t = this.target();
    if (t) this.hooks.setWaypoint({ x: t.x, z: t.z });
    else this.tip = 10;
    this.renderObjective(Infinity);
  }

  start(id: string) {
    if (!CHAPTERS.some((c) => c.id === id)) return;
    this.save.active = id;
    this.save.step = 0;
    this.persist();
    this.resume();
  }

  abandon() {
    this.save.active = null;
    this.save.step = 0;
    this.persist();
    this.hooks.setWaypoint(null);
    this.renderObjective(Infinity);
  }

  update(dt: number, x: number, z: number, speed: number) {
    this.time += dt;
    this.tip = Math.max(0, this.tip - dt);
    this.player = { x, z };
    const v = Math.abs(speed);
    if (this.cardAt && Math.hypot(x - this.cardAt.x, z - this.cardAt.z) > 150) this.closeCard();

    // Chapitre en cours : arrêt suivant.
    const c = this.active;
    const t = this.target();
    let dist = Infinity;
    if (c && t) {
      dist = Math.hypot(x - t.x, z - t.z);
      if (dist < t.r && v < STOP_SPEED) this.arrive(c, x, z);
    }
    this.startHint = null;
    if (!c) {
      // Sans chapitre en cours : s'arrêter sur le point de départ d'un chapitre le lance.
      for (const ch of CHAPTERS) {
        if (this.save.done.includes(ch.id)) continue;
        const p = this.stops.get(ch.id)![0];
        if (Math.hypot(x - p.x, z - p.z) >= p.r) continue;
        this.startHint = ch;
        if (v < START_SPEED) {
          this.startHint = null;
          this.save.active = ch.id;
          this.save.step = 0;
          this.arrive(ch, x, z);
          break;
        }
      }
    }

    // Lieux secrets.
    this.hint = null;
    let hintD = HINT_RADIUS;
    for (const s of SECRETS) {
      if (this.save.secrets.includes(s.id)) continue;
      const p = this.secretPts.get(s.id)!;
      const d = Math.hypot(x - p.x, z - p.z);
      if (d < p.r && v < SECRET_SPEED) {
        this.save.secrets.push(s.id);
        this.persist();
        const n = this.save.secrets.length;
        this.showCard(`Lieu secret ${n}/${SECRETS.length}`, s.name, s.text, 'secret', x, z);
      } else if (d < hintD) { hintD = d; this.hint = p; }
    }

    const nt = this.target();
    this.renderObjective(nt ? Math.hypot(x - nt.x, z - nt.z) : dist, v);
    this.updateBeams(dt);
  }

  private arrive(c: Chapter, x: number, z: number) {
    const i = this.save.step;
    const stop = c.stops[i];
    const n = CHAPTERS.indexOf(c);
    const kicker = `Chapitre ${ROMAN[n]} · ${c.title} · ${i + 1}/${c.stops.length}`;
    let text = stop.text;
    if (i === 0) text = `${c.intro}\n\n${text}`;
    if (i + 1 >= c.stops.length) {
      this.save.done.push(c.id);
      this.save.active = null;
      this.save.step = 0;
      text += `\n\n${c.outro}`;
      this.hooks.setWaypoint(null);
      this.showCard(kicker, `${stop.name}`, text, 'done', x, z);
    } else {
      this.save.step = i + 1;
      const next = this.target()!;
      this.hooks.setWaypoint({ x: next.x, z: next.z });
      this.showCard(kicker, stop.name, `${text}\n\nProchain arrêt : ${c.stops[i + 1].name}.`, 'story', x, z);
    }
    this.persist();
  }

  // ----- Interface ---------------------------------------------------------

  private renderObjective(dist: number, v = 0) {
    const c = this.active;
    if (!c && this.startHint) {
      const ch = this.startHint;
      this.objEl.hidden = false;
      this.objEl.innerHTML = `<small>Chapitre ${ROMAN[CHAPTERS.indexOf(ch)]} · ${esc(ch.title)}</small><b>Arrêtez-vous dans le cercle pour commencer</b>`;
      return;
    }
    if (!c) {
      this.objEl.hidden = !this.hint && !this.tip;
      if (this.hint) this.objEl.innerHTML = `<small>Lieu secret</small><b>Quelque chose se cache dans le coin…</b>`;
      else if (this.tip) this.objEl.innerHTML = `<small>Histoire de Lyon</small><b>Touche J : journal des missions</b>`;
      return;
    }
    const stop = c.stops[this.save.step];
    const t = this.target()!;
    const tooFast = dist < t.r * 1.6 && v >= STOP_SPEED;
    const d = !isFinite(dist) ? '' : dist > 1000 ? ` · ${(dist / 1000).toFixed(1)} km` : ` · ${Math.round(dist / 10) * 10} m`;
    this.objEl.hidden = false;
    this.objEl.innerHTML = `<small>Chapitre ${ROMAN[CHAPTERS.indexOf(c)]} · ${esc(c.title)}</small>` +
      `<b>${tooFast ? 'Ralentissez et arrêtez-vous dans le cercle' : `Rendez-vous : ${esc(stop.name)}${d}`}</b>`;
  }

  private showCard(kicker: string, title: string, text: string, kind: 'story' | 'secret' | 'done', x: number, z: number) {
    this.cardEl.className = `mc-${kind}`;
    this.cardEl.innerHTML = `<small>${esc(kicker)}</small><h2>${esc(title)}</h2>` +
      text.split('\n\n').map((p) => `<p>${esc(p)}</p>`).join('') +
      `<button type="button">Continuer <kbd>Entrée</kbd></button>`;
    this.cardEl.hidden = false;
    this.cardAt = { x, z };
  }

  closeCard() {
    this.cardEl.hidden = true;
    this.cardAt = null;
  }

  toggleJournal(open = this.journalEl.hidden) {
    this.journalEl.hidden = !open;
    this.resetArmed = 0;
    if (open) this.renderJournal();
  }

  private renderJournal() {
    const act = this.save.active;
    const chapters = CHAPTERS.map((c, n) => {
      const done = this.save.done.includes(c.id);
      const state = c.id === act ? `En cours · arrêt ${this.save.step + 1}/${c.stops.length}` : done ? 'Terminé' : `${c.stops.length} arrêts`;
      const btn = c.id === act
        ? `<button type="button" data-guide="${c.id}">Guider</button><button type="button" class="ghost" data-abandon>Abandonner</button>`
        : `<button type="button" data-start="${c.id}">${done ? 'Rejouer' : 'Lancer'}</button>`;
      return `<li class="${done ? 'done' : ''}${c.id === act ? ' on' : ''}"><span class="num">${ROMAN[n]}</span>` +
        `<div><b>${esc(c.title)}</b><small>${esc(c.era)} · ${state}</small><p>${esc(c.pitch)}</p></div><div class="act">${btn}</div></li>`;
    }).join('');
    const secrets = SECRETS.map((s) => {
      const f = this.save.secrets.includes(s.id);
      return `<li class="${f ? 'found' : ''}" title="${f ? esc(s.text) : 'Pas encore découvert'}">${f ? `★ ${esc(s.name)}` : `☆ ${esc(s.area)}`}</li>`;
    }).join('');
    this.journalEl.innerHTML = `
      <header><b>Journal lyonnais</b><button type="button" class="close" aria-label="Fermer le journal">✕</button></header>
      <section><h3>Histoire de Lyon <span>${this.save.done.length}/${CHAPTERS.length}</span></h3>
        <p class="lead">Lancez un chapitre, ou arrêtez-vous sur un cercle jaune de la carte.</p><ol>${chapters}</ol></section>
      <section><h3>Lieux secrets <span>${this.save.secrets.length}/${SECRETS.length}</span></h3>
        <p class="lead">Ils ne figurent sur aucune carte : roulez doucement dans les vieux quartiers.</p><ul class="secrets">${secrets}</ul></section>
      <footer><button type="button" class="ghost" data-reset>${this.resetArmed ? 'Confirmer : tout effacer' : 'Réinitialiser la progression'}</button>
        <span><kbd>J</kbd> ou <kbd>Échap</kbd> pour fermer</span></footer>`;
  }

  private onJournalClick(e: MouseEvent) {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    if (b.classList.contains('close')) { this.toggleJournal(false); return; }
    if (b.dataset.start) { this.start(b.dataset.start); this.toggleJournal(false); return; }
    if (b.dataset.guide) { this.resume(); this.toggleJournal(false); return; }
    if (b.dataset.abandon !== undefined) { this.abandon(); this.renderJournal(); return; }
    if (b.dataset.reset !== undefined) {
      if (!this.resetArmed) { this.resetArmed = 1; this.renderJournal(); return; }
      this.save = { done: [], secrets: [], active: null, step: 0 };
      this.persist();
      this.hooks.setWaypoint(null);
      this.closeCard();
      this.resetArmed = 0;
      this.renderJournal();
      this.renderObjective(Infinity);
    }
  }

  // ----- Cartes et repères 3D ------------------------------------------------

  /** Repères à dessiner : départs de chapitres (sans chapitre en cours), secrets découverts, indice proche. */
  markers(): MapMarker[] {
    const out: MapMarker[] = [];
    if (!this.save.active) {
      CHAPTERS.forEach((c, n) => {
        if (this.save.done.includes(c.id)) return;
        const p = this.stops.get(c.id)![0];
        out.push({ x: p.x, z: p.z, kind: 'story', label: ROMAN[n] });
      });
    }
    for (const id of this.save.secrets) {
      const p = this.secretPts.get(id)!;
      out.push({ x: p.x, z: p.z, kind: 'secret' });
    }
    if (this.hint) out.push({ x: this.hint.x, z: this.hint.z, kind: 'hint' });
    return out;
  }

  /** Colonnes lumineuses sur l'objectif, ou sur les départs de chapitres proches. */
  private updateBeams(dt: number) {
    const want: Point[] = [];
    const t = this.target();
    if (t) want.push(t);
    else for (const c of CHAPTERS) {
      if (this.save.done.includes(c.id)) continue;
      const p = this.stops.get(c.id)![0];
      if (Math.hypot(p.x - this.player.x, p.z - this.player.z) < 700) want.push(p);
    }
    const keys = want.map((p) => `${p.x.toFixed(0)},${p.z.toFixed(0)}`);
    // Retire les colonnes inutiles.
    this.beams = this.beams.filter((b) => {
      if (keys.includes(b.key)) return true;
      this.group.remove(b.mesh);
      return false;
    });
    want.forEach((p, k) => {
      let b = this.beams.find((x) => x.key === keys[k]);
      if (!b) {
        b = { mesh: this.makeBeam(p.r), key: keys[k], y: null, retry: 0 };
        b.mesh.position.set(p.x, 0, p.z);
        b.mesh.visible = false;
        this.group.add(b.mesh);
        this.beams.push(b);
      }
      if (b.y === null && (b.retry -= dt) <= 0) {
        b.y = this.hooks.ground(p.x, p.z);
        b.retry = 1;
        if (b.y !== null) { b.mesh.position.y = b.y; b.mesh.visible = true; }
      }
    });
    const pulse = 0.75 + 0.25 * Math.sin(this.time * 2.4);
    this.beamMat.opacity = 0.6 * pulse;
    this.ringMat.opacity = 0.35 + 0.3 * pulse;
  }

  private makeBeam(r: number) {
    const g = new THREE.Group();
    const rad = Math.min(r * 0.3, 9);
    const cyl = new THREE.Mesh(new THREE.CylinderGeometry(rad, rad, 70, 32, 1, true), this.beamMat);
    cyl.position.y = 35;
    cyl.renderOrder = 10;
    const ring = new THREE.Mesh(new THREE.RingGeometry(rad - 0.6, rad, 48), this.ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.25;
    g.add(cyl, ring);
    return g;
  }

  private persist() {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(this.save)); } catch { /* stockage indisponible */ }
  }
}

/** Dégradé vertical : opaque au sol, transparent en haut. */
function gradientTexture() {
  const c = document.createElement('canvas');
  c.width = 4; c.height = 128;
  const g = c.getContext('2d')!;
  const grd = g.createLinearGradient(0, 0, 0, 128);
  grd.addColorStop(0, 'rgba(255,255,255,0)');
  grd.addColorStop(0.75, 'rgba(255,255,255,0.35)');
  grd.addColorStop(1, 'rgba(255,255,255,1)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 4, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function el(tag: string, id: string) {
  const e = document.createElement(tag) as HTMLDivElement;
  e.id = id;
  return e;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
