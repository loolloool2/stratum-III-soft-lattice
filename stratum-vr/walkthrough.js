import * as T from 'https://cdn.jsdelivr.net/npm/three@0.179.1/build/three.module.js';
import { Gesture, GestureEngine } from './gestures.js';
import { readXRHands } from './hand-tracking.js';
import { DWELL_SECONDS, floorResponse, footprintIsFlat } from './floor-response.js';

export async function attachWalkthrough(lattice) {
  const button = document.querySelector('#walk-vr');
  const status = document.querySelector('#walk-vr-status');
  const supported = await navigator.xr?.isSessionSupported('immersive-vr').catch(() => false);
  if (!supported) {
    status.textContent = 'Open this HTTPS page in Quest Browser to walk inside the lattice.';
    return;
  }

  const renderer = new T.WebGLRenderer({ antialias: true, alpha: false });
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local');
  renderer.xr.setFramebufferScaleFactor(0.9);
  renderer.domElement.hidden = true;
  document.body.append(renderer.domElement);
  const scene = new T.Scene();
  scene.background = new T.Color(0x6d7770);
  scene.fog = new T.Fog(0x6d7770, 17, 39);
  const rig = new T.Group();
  const camera = new T.PerspectiveCamera(66, 1, 0.045, 50);
  rig.add(camera);
  scene.add(rig);
  const geometry = new T.BufferGeometry();
  const floor = new T.Mesh(geometry, new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide }));
  floor.rotation.x = -Math.PI / 2;
  floor.frustumCulled = false;
  scene.add(floor);

  const guide = document.createElement('canvas');
  guide.width = 768;
  guide.height = 224;
  const ink = guide.getContext('2d');
  const texture = new T.CanvasTexture(guide);
  texture.colorSpace = T.SRGBColorSpace;
  const panel = new T.Mesh(new T.PlaneGeometry(0.5, 0.146),
    new T.MeshBasicMaterial({ map: texture, depthTest: false, depthWrite: false }));
  panel.renderOrder = 5;
  rig.add(panel);
  const tip = new T.Vector3(0.23, -0.23, -0.85);
  const exitRay = new T.Raycaster();
  const exitPresses = new Set();
  const exitRegion = { x: 24, y: 151, w: 346, h: 56 };
  const gestures = new GestureEngine();
  const head = new T.Vector3(), forward = new T.Vector3(), orientation = new T.Quaternion();
  const modelHead = new T.Vector3(), previous = new T.Vector2(), restAnchor = new T.Vector2(), worldUp = new T.Vector3(0, 1, 0);
  const visitor = { x: 0, y: -3, dwell: 0, direction: { x: 0, y: 1 }, restDirection: { x: 0, y: 1 } };
  let session, ready = false, calibrated = false, floorSpace, oldTime, nextGuide = 0;
  let nextGeometry = 0, waiting = false, data, colors;
  let exitHovered = false;

  function hitsExit(frame, space, input) {
    if (!space || !input?.targetRaySpace || input.targetRayMode !== 'tracked-pointer') return false;
    const pose = frame.getPose(input.targetRaySpace, space)?.transform;
    if (!pose) return false;
    panel.updateWorldMatrix(true, false);
    const ray = exitRay.ray;
    ray.origin.copy(pose.position).applyMatrix4(rig.matrixWorld);
    ray.direction.set(0, 0, -1).applyQuaternion(pose.orientation).transformDirection(rig.matrixWorld);
    const hit = exitRay.intersectObject(panel, false)[0];
    if (!hit?.uv) return false;
    const x = hit.uv.x * guide.width, y = (1 - hit.uv.y) * guide.height;
    const b = exitRegion;
    return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
  }

  function updateMesh() {
    const vertices = lattice.vertices();
    const count = vertices.length / 9;
    if (!data || count > data.length / 3) {
      const capacity = Math.max(16384, 2 ** Math.ceil(Math.log2(count)));
      data = new Float32Array(capacity * 3);
      colors = new Float32Array(capacity * 3);
      geometry.dispose();
      geometry.setAttribute('position', new T.BufferAttribute(data, 3).setUsage(T.DynamicDrawUsage));
      geometry.setAttribute('color', new T.BufferAttribute(colors, 3).setUsage(T.DynamicDrawUsage));
    }
    for (let i = 0, j = 0; i < vertices.length; i += 9, j += 3) {
      data[j] = vertices[i]; data[j + 1] = vertices[i + 1]; data[j + 2] = vertices[i + 2];
      const shade = 0.57 + Math.max(0, vertices[i + 5]) * 0.43 + Math.max(0, -vertices[i + 4]) * 0.12;
      colors[j] = vertices[i + 6] * shade;
      colors[j + 1] = vertices[i + 7] * shade;
      colors[j + 2] = vertices[i + 8] * shade;
    }
    for (const name of ['position', 'color']) {
      const attribute = geometry.getAttribute(name);
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, count * 3);
      attribute.needsUpdate = true;
    }
    geometry.setDrawRange(0, count);
  }

  function paintGuide(hands, moving) {
    let message;
    if (waiting) message = 'Waiting for the cells ahead to lower';
    else if (visitor.dwell >= DWELL_SECONDS) message = 'Lattice responding · the open side is your exit';
    else if (moving) message = 'Walking · the floor clears your path';
    else if (!hands) message = 'Pause to raise the floor · enable Quest hand tracking';
    else message = 'Stand still for 1.5 seconds to raise the floor';
    ink.fillStyle = '#19201c';
    ink.fillRect(0, 0, guide.width, guide.height);
    ink.fillStyle = '#f3dcc0';
    ink.font = '600 26px system-ui';
    ink.fillText(message, 24, 40, 720);
    ink.font = '24px system-ui';
    ink.fillText('Thumb + index: Walk   ·   Ring: Left   ·   Pinky: Right', 24, 89, 720);
    ink.fillText('Controller: left stick to walk   ·   right stick to turn', 24, 134, 720);
    const b = exitRegion;
    ink.fillStyle = exitHovered ? '#f3dcc0' : '#3c4940';
    ink.fillRect(b.x, b.y, b.w, b.h);
    ink.fillStyle = exitHovered ? '#19201c' : '#f3dcc0';
    ink.font = '700 25px system-ui';
    ink.fillText('Exit VR', b.x + 16, b.y + 37);
    ink.font = '23px system-ui';
    ink.fillText('Aim and pinch or press trigger', b.x + b.w + 18, b.y + 37);
    texture.needsUpdate = true;
  }

  renderer.setAnimationLoop((time, frame) => {
    if (!ready || !frame || frame.session !== session) return;
    const space = renderer.xr.getReferenceSpace();
    const pose = space && frame.getViewerPose(space)?.transform;
    if (!pose || session.visibilityState !== 'visible') {
      gestures.reset();
      oldTime = undefined;
      return;
    }
    const dt = oldTime === undefined ? 0 : Math.min(0.05, (time - oldTime) / 1000);
    oldTime = time;
    head.copy(pose.position);
    panel.quaternion.copy(pose.orientation);
    panel.position.copy(tip).applyQuaternion(panel.quaternion).add(head);
    const aimingAtExit = Array.from(session.inputSources).some(input => hitsExit(frame, space, input));
    if (exitHovered !== aimingAtExit) {
      exitHovered = aimingAtExit;
      nextGuide = -Infinity;
    }
    if (!calibrated) {
      const cells = lattice.cells();
      const spawn = { x: 0, y: -3 };
      if (!footprintIsFlat(cells, spawn.x, spawn.y)) {
        const alternatives = cells.filter(cell => Math.abs(cell.x) < lattice.halfWidth - 0.5 &&
          Math.abs(cell.y) < lattice.halfDepth - 0.5);
        alternatives.sort((a, b) => Math.hypot(a.x, a.y + 3) - Math.hypot(b.x, b.y + 3));
        const flat = alternatives.find(cell => footprintIsFlat(cells, cell.x, cell.y));
        if (flat) Object.assign(spawn, { x: flat.x, y: flat.y });
      }
      rig.position.set(spawn.x - head.x, floorSpace ? 0 : 1.6 - head.y, -spawn.y - head.z);
      previous.set(spawn.x, spawn.y);
      restAnchor.copy(previous);
      calibrated = true;
    }
    const hands = readXRHands(frame, space);
    const { action } = gestures.update(hands);
    let stride = action === Gesture.WALK ? 1 : 0, turn = action === Gesture.LEFT ? 1 : action === Gesture.RIGHT ? -1 : 0;
    if (!hands.length) {
      for (const input of session.inputSources) {
        const axes = input.gamepad?.mapping === 'xr-standard' && input.gamepad.axes;
        if (!axes || axes.length < 4) continue;
        if (input.handedness === 'left' && Math.abs(axes[3]) > 0.2) stride = -axes[3];
        if (input.handedness === 'right' && Math.abs(axes[2]) > 0.25) turn = -axes[2];
      }
    }
    if (exitHovered || exitPresses.size) stride = 0;

    const pivot = head.clone().setY(0).applyAxisAngle(worldUp, rig.rotation.y);
    const angle = turn * dt * 0.68;
    rig.position.add(pivot).sub(pivot.clone().applyAxisAngle(worldUp, angle));
    rig.rotation.y += angle;
    rig.updateMatrixWorld(true);
    modelHead.copy(head).applyMatrix4(rig.matrixWorld);
    orientation.copy(pose.orientation);
    forward.set(0, 0, -1).applyQuaternion(orientation).setY(0);
    if (forward.lengthSq() > 0.0001) {
      forward.normalize().applyAxisAngle(worldUp, rig.rotation.y);
      const sign = stride < 0 ? -1 : 1;
      visitor.direction = { x: forward.x * sign, y: -forward.z * sign };
    } else forward.set(0, 0, 0);

    const distance = stride * dt * 1.05;
    const limitX = Math.max(Math.abs(modelHead.x), lattice.halfWidth - 0.38);
    const limitY = Math.max(Math.abs(modelHead.z), lattice.halfDepth - 0.38);
    const nextX = T.MathUtils.clamp(modelHead.x + forward.x * distance, -limitX, limitX);
    const nextY = T.MathUtils.clamp(-modelHead.z - forward.z * distance, -limitY, limitY);
    waiting = !!stride && !footprintIsFlat(lattice.cells(), nextX, nextY);
    if (stride && !waiting) {
      rig.position.x += nextX - modelHead.x;
      rig.position.z += -nextY - modelHead.z;
      modelHead.x = nextX;
      modelHead.z = -nextY;
    }
    visitor.x = modelHead.x;
    visitor.y = -modelHead.z;
    const inside = Math.abs(visitor.x) < lattice.halfWidth - 0.36 && Math.abs(visitor.y) < lattice.halfDepth - 0.36;
    const moving = !!stride || previous.distanceToSquared({ x: visitor.x, y: visitor.y }) > (0.08 * dt + 0.003) ** 2;
    const drifted = restAnchor.distanceToSquared({ x: visitor.x, y: visitor.y }) > 0.085 ** 2;
    if (!inside || moving || drifted) {
      visitor.dwell = 0;
      restAnchor.set(visitor.x, visitor.y);
    } else if (visitor.dwell < DWELL_SECONDS) {
      visitor.dwell += dt;
      visitor.restDirection = { ...visitor.direction };
    }
    previous.set(visitor.x, visitor.y);
    lattice.step(dt);
    if (time >= nextGeometry) {
      updateMesh();
      nextGeometry = time + 1000 / 36;
    }
    if (time >= nextGuide) {
      paintGuide(hands.length, moving);
      nextGuide = time + 180;
    }
    renderer.render(scene, camera);
  });

  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true;
    status.textContent = '';
    let started;
    try {
      started = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['hand-tracking', 'local-floor'] });
      session = started;
      started.addEventListener('end', () => {
        ready = false;
        session = null;
        exitPresses.clear();
        exitHovered = false;
        gestures.reset();
        lattice.leave();
        button.disabled = false;
      }, { once: true });
      const selectsExit = event => ready && session === started && started.visibilityState === 'visible' &&
        hitsExit(event.frame, renderer.xr.getReferenceSpace(), event.inputSource);
      started.addEventListener('selectstart', event => {
        if (selectsExit(event)) exitPresses.add(event.inputSource);
      });
      started.addEventListener('selectend', event => exitPresses.delete(event.inputSource));
      started.addEventListener('inputsourceschange', event => {
        for (const input of event.removed) exitPresses.delete(input);
      });
      started.addEventListener('select', event => {
        if (exitPresses.has(event.inputSource) && selectsExit(event)) {
          started.end().catch(() => {});
        }
      });
      floorSpace = await started.requestReferenceSpace('local-floor').catch(() => null);
      if (session !== started) return;
      await renderer.xr.setSession(started);
      if (session !== started) return;
      if (floorSpace) renderer.xr.setReferenceSpace(floorSpace);
      visitor.dwell = 0;
      visitor.direction = { x: 0, y: 1 };
      rig.rotation.set(0, 0, 0);
      calibrated = false;
      oldTime = undefined;
      nextGuide = nextGeometry = -Infinity;
      lattice.enter(visitor, floorResponse);
      ready = true;
    } catch (error) {
      if (started) await started.end().catch(() => {});
      status.textContent = (started ? 'VR graphics setup failed. ' : 'Could not start a VR session. ') + error.message;
      button.disabled = false;
    }
  };
}
