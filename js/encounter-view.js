/** The encounter's optional Three.js view. No classification or DOM state. */
import { buildVessel, makeGlowTexture, DEFAULT_CONFIG, LIGHT_COLOURS } from './lights.js';
import { visibilityAt, localAtBearing } from './navigation.js';

export function createEncounterView(scene) {
  if (!scene || scene.pending || scene.failed) return null;
  const { THREE, targetAnchor: root } = scene;
  const glow = makeGlowTexture(THREE);
  const ship = buildVessel(THREE);
  root.add(ship.group);
  const lamps = DEFAULT_CONFIG.lights.map((def) => {
    const material = new THREE.SpriteMaterial({ map: glow, color: LIGHT_COLOURS[def.colour],
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
    const sprite = new THREE.Sprite(material);
    sprite.position.fromArray(def.pos);
    sprite.scale.setScalar(7);
    root.add(sprite);
    return { def, sprite };
  });
  const overlays = new THREE.Group();
  scene.scene.add(overlays);
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const line = new THREE.Line(geometry, new THREE.LineDashedMaterial({
    color: 0x3fe0ff, dashSize: 12, gapSize: 8, transparent: true, opacity: 0.85 }));
  const ownVector = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 12, 0), 90, 0x22d17c, 22, 12);
  const targetVector = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 12, 0), 90, 0xffb347, 22, 12);
  overlays.add(line, ownVector, targetVector);
  let active = false;
  root.visible = overlays.visible = false;
  const roles = { standon: 0x0a2317, giveway: 0x27200f, none: 0x121b26 };
  const ownHull = scene.vesselAnchor.userData.hullMaterials?.[0];
  const rad = (deg) => deg * Math.PI / 180;

  function render(state, verdict, options) {
    if (!active) return;
    ship.setDaylight?.(scene.dayMix ?? 0);
    // Own vessel heads 000° at the origin, so relative bearing = true bearing.
    const { x, z } = localAtBearing(state.bearing, state.range);
    root.position.set(x, 0, z);
    root.rotation.y = -rad(state.heading);   // clockwise heading, starboard = −X
    for (const { def, sprite } of lamps) {
      const visibility = visibilityAt(def, verdict.aspectFromTarget);
      sprite.visible = visibility > 0.01;
      sprite.material.opacity = visibility;
      sprite.scale.setScalar(4 + 5 * visibility);
    }
    const positions = geometry.attributes.position;
    positions.setXYZ(0, 0, 10, 0); positions.setXYZ(1, x, 10, z);
    positions.needsUpdate = true;
    geometry.computeBoundingSphere(); line.computeLineDistances();
    line.visible = options.bearings;
    ownVector.visible = targetVector.visible = options.vectors;
    targetVector.position.set(x, 12, z);
    const ahead = localAtBearing(state.heading);
    targetVector.setDirection(new THREE.Vector3(ahead.x, 0, ahead.z));
    ownHull?.emissive.setHex(roles[verdict.ownRole]);
    ship.materials[0].emissive.setHex(roles[verdict.targetRole]);
  }

  return {
    render,
    setActive(on) {
      active = on; root.visible = overlays.visible = on;
      if (!on) ownHull?.emissive.setHex(roles.none);
    },
    frame(state) {
      const half = localAtBearing(state.bearing, state.range / 2);
      const middle = new THREE.Vector3(half.x, 6, half.z);
      scene.frameArea(middle, state.range * 1.05 + 230, state.bearing + 270, 58);
    },
    dispose() {
      // ArrowHelper internally shares geometry: de-duplicate resources before freeing.
      const geometries = new Set(), materials = new Set();
      for (const group of [root, overlays]) group.traverse((object) => {
        if (object.geometry) geometries.add(object.geometry);
        for (const material of Array.isArray(object.material) ? object.material : [object.material])
          if (material) materials.add(material);
      });
      geometries.forEach((resource) => resource.dispose());
      materials.forEach((resource) => resource.dispose());
      glow.dispose(); root.clear(); root.visible = false; overlays.removeFromParent();
      ownHull?.emissive.setHex(roles.none);
    }
  };
}
