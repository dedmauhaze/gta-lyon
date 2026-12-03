import * as THREE from 'three/webgpu';
import { vec3 } from 'three/tsl';

/**
 * Ombre de contact douce sous le véhicule. Le photomaillage ne reçoit pas les ombres temps réel
 * (son éclairage est déjà dans les photos) : sans elle, la voiture semblerait flotter.
 */
export function createBlobShadow(): THREE.Mesh {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 128;
  const g = c.getContext('2d')!;
  g.translate(32, 64);
  g.scale(1, 2);
  const grad = g.createRadialGradient(0, 0, 4, 0, 0, 31);
  grad.addColorStop(0, 'rgba(0,0,0,0.75)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.5)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(-32, -32, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.MeshBasicNodeMaterial({ map: tex, color: 0x000000, transparent: true, depthWrite: false });
  (mat as unknown as { emissiveNode: unknown }).emissiveNode = vec3(0, 0, 0);
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -4;
  mat.polygonOffsetUnits = -4;
  const geo = new THREE.PlaneGeometry(2.7, 5.6);
  geo.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'blob-shadow';
  mesh.renderOrder = 1;
  return mesh;
}
