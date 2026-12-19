import * as THREE from "three";
import { VRButton } from "three/addons/webxr/VRButton.js";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";

// ─── DOM Elements ───────────────────────────────────────────────────────────
const canvasRoot = document.getElementById("canvas-root");
const loadingOverlay = document.getElementById("loading-overlay");
const loadingTitle = document.getElementById("loading-title");
const loadingSubtitle = document.getElementById("loading-subtitle");
const sceneTitleEl = document.getElementById("scene-title");
const btnFps = document.getElementById("btn-fps");
const btnFly = document.getElementById("btn-fly");
const btnReset = document.getElementById("btn-reset");
const btnHelp = document.getElementById("btn-help");
const btnCloseHelp = document.getElementById("btn-close-help");
const controlsPanel = document.getElementById("controls-panel");
const crosshair = document.getElementById("crosshair");
const navDock = document.getElementById("nav-dock");
const roomTabsEl = document.getElementById("room-tabs");
const waypointPillsEl = document.getElementById("waypoint-pills");

// ─── Three.js + Spark Setup ─────────────────────────────────────────────────
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0e14);

const camera = new THREE.PerspectiveCamera(
  68,
  window.innerWidth / window.innerHeight,
  0.03,
  200
);

// Player rig holds the camera so WebXR standing height & locomotion compose cleanly
const playerRig = new THREE.Group();
scene.add(playerRig);
playerRig.add(camera);

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
canvasRoot.appendChild(renderer.domElement);

// Add WebXR VR Button
const vrButton = VRButton.createButton(renderer);
vrButton.style.bottom = "18px";
document.body.appendChild(vrButton);

// Spark 3D Gaussian Splatting Renderer
const spark = new SparkRenderer({ renderer });
scene.add(spark);

// Subtle ambient light for UI helpers (reticle & waypoint beacons)
scene.add(new THREE.AmbientLight(0xffffff, 1.0));

// ─── Navigation & Warp Visuals ──────────────────────────────────────────────
const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();

// Glowing warp reticle on the floor
const reticleGroup = new THREE.Group();
const outerRing = new THREE.Mesh(
  new THREE.RingGeometry(0.18, 0.24, 32),
  new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.9,
    depthTest: false,
  })
);
outerRing.rotation.x = -Math.PI / 2;
const innerDot = new THREE.Mesh(
  new THREE.CircleGeometry(0.06, 20),
  new THREE.MeshBasicMaterial({
    color: 0xffffff,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.95,
    depthTest: false,
  })
);
innerDot.rotation.x = -Math.PI / 2;
reticleGroup.add(outerRing, innerDot);
reticleGroup.visible = false;
scene.add(reticleGroup);

// Waypoint markers group (clickable glowing floor nodes from the Full Tour path)
const waypointGroup = new THREE.Group();
scene.add(waypointGroup);

// ─── State ──────────────────────────────────────────────────────────────────
let navConfig = null;
let currentRoom = null;
let currentRoomIndex = 0;
let currentSplat = null;

let yaw = 0;
let pitch = 0;
let eyeHeight = 1.6;
let walkMode = true;

const keys = new Set();
let isDragging = false;
let pointerDownPos = { x: 0, y: 0 };
let lastPointerPos = { x: 0, y: 0 };
let pointerMovedDist = 0;
let isPointerLocked = false;

// Smooth warp interpolation
let warpAnim = null;

// VR Controller & Locomotion state
const vrControllers = [];
let vrSnapCooldown = 0;
let vrRoomSwitchCooldown = 0;
const vrTempMatrix = new THREE.Matrix4();
const vrRayOrigin = new THREE.Vector3();
const vrRayDir = new THREE.Vector3();
const vrHitPoint = new THREE.Vector3();

// ─── Helper Functions ───────────────────────────────────────────────────────
function clampToBounds(pos) {
  if (!currentRoom || !currentRoom.bounds) return pos;
  const b = currentRoom.bounds;
  pos.x = THREE.MathUtils.clamp(pos.x, b.min_x, b.max_x);
  pos.z = THREE.MathUtils.clamp(pos.z, b.min_z, b.max_z);
  return pos;
}

function applyDesktopCameraOrientation() {
  if (renderer.xr.isPresenting) return;
  camera.rotation.order = "YXZ";
  camera.rotation.y = yaw;
  camera.rotation.x = pitch;
  camera.rotation.z = 0;
}

function startWarpTo(targetXZ, targetYaw = null) {
  const clamped = clampToBounds(new THREE.Vector3(targetXZ.x, 0, targetXZ.z));
  warpAnim = {
    startPos: playerRig.position.clone(),
    endPos: new THREE.Vector3(clamped.x, playerRig.position.y, clamped.z),
    startYaw: yaw,
    endYaw: targetYaw,
    elapsed: 0,
    duration: 0.42,
  };
}

function resetToSpawn() {
  if (!currentRoom) return;
  const sp = currentRoom.spawn || { position: [0, 1.6, 0], yaw: 0, pitch: 0 };
  eyeHeight = currentRoom.eye_height || 1.6;
  playerRig.position.set(sp.position[0], 0, sp.position[2]);
  camera.position.set(0, renderer.xr.isPresenting ? 0 : eyeHeight, 0);
  yaw = sp.yaw || 0;
  pitch = sp.pitch || 0;
  warpAnim = null;
  applyDesktopCameraOrientation();
}

function rebuildWaypointMarkers(room) {
  while (waypointGroup.children.length > 0) {
    waypointGroup.remove(waypointGroup.children[0]);
  }
  waypointPillsEl.innerHTML = "";
  const wps = room.waypoints || [];
  if (wps.length <= 1) return;

  wps.forEach((wp, idx) => {
    // 3D floor disc marker
    const disc = new THREE.Mesh(
      new THREE.RingGeometry(0.11, 0.16, 24),
      new THREE.MeshBasicMaterial({
        color: 0xf59e0b,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.65,
      })
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(wp.position[0], 0.02, wp.position[2]);
    disc.userData = { waypoint: wp };
    waypointGroup.add(disc);

    // Bottom HUD quick-jump pill
    const pill = document.createElement("button");
    pill.className = "wp-pill";
    pill.textContent = wp.label || `View ${idx + 1}`;
    pill.addEventListener("click", () => {
      startWarpTo(
        new THREE.Vector3(wp.position[0], 0, wp.position[2]),
        typeof wp.yaw === "number" ? wp.yaw : null
      );
    });
    waypointPillsEl.appendChild(pill);
  });
}

async function loadRoom(index) {
  if (!navConfig || !navConfig.rooms || !navConfig.rooms[index]) return;
  currentRoomIndex = index;
  currentRoom = navConfig.rooms[index];

  loadingOverlay.classList.remove("fade-out", "hidden");
  loadingTitle.textContent = `Loading ${currentRoom.name || "Interior"}...`;
  loadingSubtitle.textContent = currentRoom.splat_url;

  if (currentSplat) {
    scene.remove(currentSplat);
    if (typeof currentSplat.dispose === "function") {
      currentSplat.dispose();
    }
    currentSplat = null;
  }

  // Update active room tab
  document.querySelectorAll(".room-tab").forEach((el, i) => {
    el.classList.toggle("active", i === index);
  });

  floorPlane.constant = -(currentRoom.floor_y || 0);
  resetToSpawn();
  rebuildWaypointMarkers(currentRoom);

  try {
    currentSplat = new SplatMesh({ url: currentRoom.splat_url });
    scene.add(currentSplat);
    if (currentSplat.initialized) {
      await currentSplat.initialized;
    }
  } catch (err) {
    console.error("Failed to load splat:", err);
    loadingTitle.textContent = "Could not load 3D scene";
    loadingSubtitle.textContent = String(err.message || err);
    return;
  }

  loadingOverlay.classList.add("fade-out");
  setTimeout(() => loadingOverlay.classList.add("hidden"), 380);
}

// ─── WebXR Controllers (VR Raycast Warp + Thumbstick Move) ──────────────────
function setupVRControllers() {
  for (let i = 0; i < 2; i++) {
    const controller = renderer.xr.getController(i);
    const laserGeom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, -6),
    ]);
    const laserMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.75,
    });
    const laser = new THREE.Line(laserGeom, laserMat);
    controller.add(laser);

    controller.addEventListener("selectend", () => {
      if (!renderer.xr.isPresenting) return;
      vrTempMatrix.identity().extractRotation(controller.matrixWorld);
      vrRayOrigin.setFromMatrixPosition(controller.matrixWorld);
      vrRayDir.set(0, 0, -1).applyMatrix4(vrTempMatrix).normalize();
      const ray = new THREE.Ray(vrRayOrigin, vrRayDir);
      if (ray.intersectPlane(floorPlane, vrHitPoint)) {
        if (vrRayOrigin.distanceTo(vrHitPoint) < 18.0) {
          startWarpTo(vrHitPoint);
        }
      }
    });

    playerRig.add(controller);
    vrControllers.push(controller);
  }

  renderer.xr.addEventListener("sessionstart", () => {
    // In VR, headset tracking supplies real standing eye height above playerRig.y = 0
    camera.position.set(0, 0, 0);
    reticleGroup.visible = false;
  });

  renderer.xr.addEventListener("sessionend", () => {
    camera.position.set(0, eyeHeight, 0);
    applyDesktopCameraOrientation();
  });
}

function updateVRLocomotion(dt) {
  const session = renderer.xr.getSession();
  if (!session) return;

  vrSnapCooldown = Math.max(0, vrSnapCooldown - dt);
  vrRoomSwitchCooldown = Math.max(0, vrRoomSwitchCooldown - dt);

  const headDir = new THREE.Vector3();
  camera.getWorldDirection(headDir);
  headDir.y = 0;
  if (headDir.lengthSq() > 1e-6) headDir.normalize();
  const rightDir = new THREE.Vector3(-headDir.z, 0, headDir.x);

  for (const src of session.inputSources) {
    const gp = src.gamepad;
    if (!gp) continue;

    // Thumbstick axes (indices 2,3 on Quest/Touch, fallback 0,1)
    const axX = gp.axes.length >= 4 ? gp.axes[2] : gp.axes[0] || 0;
    const axY = gp.axes.length >= 4 ? gp.axes[3] : gp.axes[1] || 0;

    if (src.handedness === "left") {
      if (Math.abs(axX) > 0.15 || Math.abs(axY) > 0.15) {
        const speed = 2.4 * dt;
        playerRig.position.addScaledVector(headDir, -axY * speed);
        playerRig.position.addScaledVector(rightDir, axX * speed);
        clampToBounds(playerRig.position);
      }
    } else if (src.handedness === "right") {
      if (Math.abs(axX) > 0.65 && vrSnapCooldown <= 0) {
        const turn = axX > 0 ? -Math.PI / 6 : Math.PI / 6;
        playerRig.rotation.y += turn;
        vrSnapCooldown = 0.35;
      }
    }

    // Button A/X cycles rooms if multi-room tour
    if (
      navConfig &&
      navConfig.rooms.length > 1 &&
      gp.buttons[4] &&
      gp.buttons[4].pressed &&
      vrRoomSwitchCooldown <= 0
    ) {
      vrRoomSwitchCooldown = 0.6;
      loadRoom((currentRoomIndex + 1) % navConfig.rooms.length);
    }
  }

  // Update VR teleport reticle from primary controller ray
  let showedReticle = false;
  for (const ctrl of vrControllers) {
    vrTempMatrix.identity().extractRotation(ctrl.matrixWorld);
    vrRayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
    vrRayDir.set(0, 0, -1).applyMatrix4(vrTempMatrix).normalize();
    const ray = new THREE.Ray(vrRayOrigin, vrRayDir);
    if (ray.intersectPlane(floorPlane, vrHitPoint) && vrRayOrigin.distanceTo(vrHitPoint) < 15.0) {
      clampToBounds(vrHitPoint);
      reticleGroup.position.set(vrHitPoint.x, 0.02, vrHitPoint.z);
      reticleGroup.visible = true;
      showedReticle = true;
      break;
    }
  }
  if (!showedReticle) reticleGroup.visible = false;
}

// ─── Desktop Input Handlers ─────────────────────────────────────────────────
const domEl = renderer.domElement;

domEl.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || isPointerLocked) return;
  isDragging = true;
  pointerMovedDist = 0;
  pointerDownPos = { x: e.clientX, y: e.clientY };
  lastPointerPos = { x: e.clientX, y: e.clientY };
  domEl.classList.add("dragging");
});

window.addEventListener("pointermove", (e) => {
  if (renderer.xr.isPresenting) return;

  if (isPointerLocked) {
    yaw -= e.movementX * 0.0022;
    pitch = THREE.MathUtils.clamp(pitch - e.movementY * 0.0022, -1.35, 1.35);
    applyDesktopCameraOrientation();
    return;
  }

  if (isDragging) {
    const dx = e.clientX - lastPointerPos.x;
    const dy = e.clientY - lastPointerPos.y;
    pointerMovedDist += Math.hypot(dx, dy);
    lastPointerPos = { x: e.clientX, y: e.clientY };
    yaw -= dx * 0.0042;
    pitch = THREE.MathUtils.clamp(pitch - dy * 0.0042, -1.35, 1.35);
    applyDesktopCameraOrientation();
    reticleGroup.visible = false;
    return;
  }

  // Hover floor raycast for click-to-warp reticle
  pointerNDC.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointerNDC.y = -(e.clientY / window.innerHeight) * 2 + 1;
  raycaster.setFromCamera(pointerNDC, camera);
  const hit = new THREE.Vector3();
  if (raycaster.ray.intersectPlane(floorPlane, hit)) {
    const dist = camera.getWorldPosition(new THREE.Vector3()).distanceTo(hit);
    if (dist > 0.35 && dist < 24.0) {
      clampToBounds(hit);
      reticleGroup.position.set(hit.x, 0.025, hit.z);
      reticleGroup.visible = true;
      return;
    }
  }
  reticleGroup.visible = false;
});

window.addEventListener("pointerup", (e) => {
  if (!isDragging) return;
  isDragging = false;
  domEl.classList.remove("dragging");

  // Treat short stationary click as Click-to-Warp
  if (pointerMovedDist < 6 && e.target === domEl) {
    pointerNDC.x = (e.clientX / window.innerWidth) * 2 - 1;
    pointerNDC.y = -(e.clientY / window.innerHeight) * 2 + 1;
    raycaster.setFromCamera(pointerNDC, camera);

    // Check if user clicked a waypoint marker first
    const wpHits = raycaster.intersectObjects(waypointGroup.children, false);
    if (wpHits.length > 0 && wpHits[0].object.userData.waypoint) {
      const wp = wpHits[0].object.userData.waypoint;
      startWarpTo(new THREE.Vector3(wp.position[0], 0, wp.position[2]), wp.yaw);
      return;
    }

    const hit = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(floorPlane, hit)) {
      const dist = camera.getWorldPosition(new THREE.Vector3()).distanceTo(hit);
      if (dist > 0.35 && dist < 24.0) {
        startWarpTo(hit);
      }
    }
  }
});

// Pointer Lock FPS Look
document.addEventListener("pointerlockchange", () => {
  isPointerLocked = document.pointerLockElement === domEl;
  btnFps.classList.toggle("active", isPointerLocked);
  crosshair.classList.toggle("hidden", !isPointerLocked);
  if (isPointerLocked) reticleGroup.visible = false;
});

function togglePointerLock() {
  if (document.pointerLockElement === domEl) {
    document.exitPointerLock();
  } else {
    domEl.requestPointerLock();
  }
}

window.addEventListener("keydown", (e) => {
  keys.add(e.code);
  if (e.code === "KeyL") togglePointerLock();
  if (e.code === "KeyR") resetToSpawn();
  if (e.code === "KeyF") {
    walkMode = !walkMode;
    btnFly.textContent = walkMode ? "Walk Mode" : "Free Fly";
    btnFly.classList.toggle("active", !walkMode);
    if (walkMode) camera.position.y = eyeHeight;
  }
  if (e.code === "BracketRight" && navConfig && navConfig.rooms.length > 1) {
    loadRoom((currentRoomIndex + 1) % navConfig.rooms.length);
  }
  if (e.code === "BracketLeft" && navConfig && navConfig.rooms.length > 1) {
    loadRoom((currentRoomIndex - 1 + navConfig.rooms.length) % navConfig.rooms.length);
  }
});

window.addEventListener("keyup", (e) => keys.delete(e.code));

btnFps.addEventListener("click", togglePointerLock);
btnReset.addEventListener("click", resetToSpawn);
btnFly.addEventListener("click", () => {
  walkMode = !walkMode;
  btnFly.textContent = walkMode ? "Walk Mode" : "Free Fly";
  btnFly.classList.toggle("active", !walkMode);
  if (walkMode) camera.position.y = eyeHeight;
});
btnHelp.addEventListener("click", () => controlsPanel.classList.toggle("hidden"));
btnCloseHelp.addEventListener("click", () => controlsPanel.classList.add("hidden"));

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ─── Main Animation Loop ────────────────────────────────────────────────────
const clock = new THREE.Clock();

renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.05);

  // Subtle pulse on warp reticle
  if (reticleGroup.visible) {
    const pulse = 1.0 + 0.08 * Math.sin(performance.now() * 0.007);
    outerRing.scale.setScalar(pulse);
  }

  // Smooth click-to-warp animation
  if (warpAnim) {
    warpAnim.elapsed += dt;
    const t = Math.min(1, warpAnim.elapsed / warpAnim.duration);
    const ease = 1 - Math.pow(1 - t, 3);
    playerRig.position.lerpVectors(warpAnim.startPos, warpAnim.endPos, ease);
    if (warpAnim.endYaw !== null && !renderer.xr.isPresenting) {
      let diff = warpAnim.endYaw - warpAnim.startYaw;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      yaw = warpAnim.startYaw + diff * ease;
      applyDesktopCameraOrientation();
    }
    if (t >= 1) warpAnim = null;
  }

  if (renderer.xr.isPresenting) {
    updateVRLocomotion(dt);
  } else {
    // Desktop keyboard movement (WASD / Arrows)
    const speed = (keys.has("ShiftLeft") || keys.has("ShiftRight") ? 4.2 : 2.2) * dt;
    const forward = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    let moved = false;

    if (keys.has("KeyW") || keys.has("ArrowUp")) {
      playerRig.position.addScaledVector(forward, speed);
      moved = true;
    }
    if (keys.has("KeyS") || keys.has("ArrowDown")) {
      playerRig.position.addScaledVector(forward, -speed);
      moved = true;
    }
    if (keys.has("KeyD") || keys.has("ArrowRight")) {
      playerRig.position.addScaledVector(right, speed);
      moved = true;
    }
    if (keys.has("KeyA") || keys.has("ArrowLeft")) {
      playerRig.position.addScaledVector(right, -speed);
      moved = true;
    }
    if (!walkMode) {
      if (keys.has("KeyE") || keys.has("Space")) {
        camera.position.y += speed;
      }
      if (keys.has("KeyQ") || keys.has("ControlLeft")) {
        camera.position.y = Math.max(0.3, camera.position.y - speed);
      }
    }
    if (moved) {
      warpAnim = null;
      clampToBounds(playerRig.position);
    }
  }

  renderer.render(scene, camera);
});

// ─── Bootstrap Scene from nav.json ──────────────────────────────────────────
async function init() {
  setupVRControllers();
  try {
    const res = await fetch("./nav.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    navConfig = await res.json();
  } catch (err) {
    loadingTitle.textContent = "Failed to load nav.json";
    loadingSubtitle.textContent = "Serve this folder over HTTP (e.g. HouseView local preview or GitHub Pages).";
    return;
  }

  sceneTitleEl.textContent = navConfig.title || "HouseView 3D Tour";
  document.title = `${sceneTitleEl.textContent} — HouseView VR`;

  const rooms = navConfig.rooms || [];
  if (rooms.length > 1) {
    rooms.forEach((room, idx) => {
      const btn = document.createElement("button");
      btn.className = "room-tab";
      if (room.thumbnail) {
        const img = document.createElement("img");
        img.src = room.thumbnail;
        img.alt = room.name;
        btn.appendChild(img);
      }
      const span = document.createElement("span");
      span.textContent = room.name || `Area ${idx + 1}`;
      btn.appendChild(span);
      btn.addEventListener("click", () => loadRoom(idx));
      roomTabsEl.appendChild(btn);
    });
  }

  if (rooms.length > 1 || (rooms[0]?.waypoints?.length || 0) > 1) {
    navDock.classList.remove("hidden");
  }

  await loadRoom(0);
}

init();
