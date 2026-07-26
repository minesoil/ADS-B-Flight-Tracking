// =============================================================================
// radar.js — the 3D radar scope. Receiver sits at the origin; every aircraft
// is plotted in local East/North/Up kilometers relative to the station, with
// altitude vertically exaggerated so climb/descent reads clearly at radar
// range scales. Drag to orbit, scroll to zoom, right-drag to pan.
// =============================================================================
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const COLOR_ICE   = new THREE.Color(0x5fd0e8);
const COLOR_AMBER = new THREE.Color(0xffb020);
const COLOR_ALERT = new THREE.Color(0xff4433);
const COLOR_RING  = 0x6b4a18;
const COLOR_GRID  = 0x18222c;

function altitudeColor(altFt, emergency){
  if (emergency) return COLOR_ALERT.clone();
  const t = THREE.MathUtils.clamp(altFt / 38000, 0, 1);
  return COLOR_ICE.clone().lerp(COLOR_AMBER, t);
}

// ---- canvas texture helpers -------------------------------------------------

function makeSweepTexture(){
  const size = 512;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  const cx = size / 2, cy = size / 2;
  let grad;
  if (ctx.createConicGradient){
    grad = ctx.createConicGradient(0, cx, cy);
    grad.addColorStop(0.0,  "rgba(255,176,32,0.55)");
    grad.addColorStop(0.02, "rgba(255,176,32,0.32)");
    grad.addColorStop(0.16, "rgba(255,176,32,0.0)");
    grad.addColorStop(1.0,  "rgba(255,176,32,0.0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  } else {
    // Fallback for browsers without conic gradients: manual wedge fill.
    ctx.translate(cx, cy);
    const steps = 120;
    for (let i = 0; i < steps; i++){
      const a0 = (i / steps) * Math.PI * 2;
      const frac = i / steps;
      const alpha = frac < 0.16 ? 0.5 * (1 - frac / 0.16) : 0;
      if (alpha <= 0) continue;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, size / 2, a0, a0 + (Math.PI * 2) / steps + 0.01);
      ctx.closePath();
      ctx.fillStyle = `rgba(255,176,32,${alpha})`;
      ctx.fill();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeLabelSprite(text, color = "#8a97a8", size = 64, weight = 600){
  const c = document.createElement("canvas");
  c.width = 256; c.height = 96;
  const ctx = c.getContext("2d");
  ctx.font = `${weight} ${size}px 'IBM Plex Mono', monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(text, 128, 48);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(10, 3.75, 1);
  return sprite;
}

// A small chevron lying flat in the XZ plane, apex pointing toward -Z
// (north) at rotation.y = 0. Shared across every aircraft mesh — only the
// per-instance transform and material color differ.
function makeChevronGeometry(){
  const positions = new Float32Array([
    0,     0, -2.0,   // apex / nose
    1.15,  0,  1.4,   // rear right
   -0.2,   0,  0.65,  // rear notch (gives it a chevron silhouette)
   -1.15,  0,  1.4,   // rear left
  ]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  geo.computeVertexNormals();
  return geo;
}

// ---- main class --------------------------------------------------------------

export class RadarScene {
  constructor(mountEl){
    this.mount = mountEl;
    this.config = { ringsNm: [25, 50, 100, 150], exaggeration: 10, showTrails: true };
    this.aircraftMeshes = new Map(); // hex -> { mesh, stalk, trail, trailPositions[] }
    this.selectedHex = null;

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x0a0e16, 0.0016);

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 4000);
    this._defaultCamPos = new THREE.Vector3(0, 175, 255);
    this.camera.position.copy(this._defaultCamPos);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.mount.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 30;
    this.controls.maxDistance = 900;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.target.set(0, 0, 0);

    this._buildScopeFloor();
    this._buildSweep();
    this._buildOrigin();

    this._chevronGeo = makeChevronGeometry();

    window.addEventListener("resize", () => this.resize());
    this.resize();

    this._clock = new THREE.Clock();
    this._animate = this._animate.bind(this);
    requestAnimationFrame(this._animate);
  }

  // -- scope geometry ----------------------------------------------------------

  _buildScopeFloor(){
    this.floorGroup = new THREE.Group();
    this.scene.add(this.floorGroup);

    const maxR = 300;
    const floorGeo = new THREE.CircleGeometry(maxR, 64);
    const floorMat = new THREE.MeshBasicMaterial({
      color: 0x0c121a, transparent: true, opacity: 0.55, side: THREE.DoubleSide,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    this.floorGroup.add(floor);

    this.ringGroup = new THREE.Group();
    this.floorGroup.add(this.ringGroup);

    this.compassGroup = new THREE.Group();
    this.floorGroup.add(this.compassGroup);
    const dirs = [
      ["N", 0, -1], ["E", 1, 0], ["S", 0, 1], ["W", -1, 0],
    ];
    this._compassLabels = dirs.map(([txt, dx, dz]) => {
      const s = makeLabelSprite(txt, "#ffb020", 72, 700);
      s.scale.set(9, 3.4, 1);
      this.compassGroup.add(s);
      return { sprite: s, dx, dz };
    });

    // faint spokes every 30 degrees
    const spokeMat = new THREE.LineBasicMaterial({ color: COLOR_GRID, transparent: true, opacity: 0.5 });
    for (let deg = 0; deg < 360; deg += 30){
      const rad = THREE.MathUtils.degToRad(deg);
      const pts = [
        new THREE.Vector3(0, 0.01, 0),
        new THREE.Vector3(Math.sin(rad) * maxR, 0.01, -Math.cos(rad) * maxR),
      ];
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      this.floorGroup.add(new THREE.Line(geo, spokeMat));
    }
  }

  _buildSweep(){
    const tex = makeSweepTexture();
    const geo = new THREE.CircleGeometry(300, 96);
    const mat = new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = 0.03;
    this.sweepGroup = new THREE.Group();
    this.sweepGroup.add(mesh);
    this.scene.add(this.sweepGroup);
  }

  _buildOrigin(){
    const geo = new THREE.RingGeometry(1.2, 1.8, 24);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.9, side: THREE.DoubleSide });
    const ring = new THREE.Mesh(geo, mat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.05;
    this.scene.add(ring);
  }

  _rebuildRings(){
    // clear old
    while (this.ringGroup.children.length){
      const c = this.ringGroup.children.pop();
      c.geometry?.dispose(); c.material?.dispose();
    }
    while (this._ringLabels?.length){
      const s = this._ringLabels.pop();
      this.floorGroup.remove(s);
    }
    this._ringLabels = [];

    const mat = new THREE.LineBasicMaterial({ color: COLOR_RING, transparent: true, opacity: 0.8 });
    for (const nm of this.config.ringsNm){
      const radiusKm = nm * 1.852;
      const curve = new THREE.EllipseCurve(0, 0, radiusKm, radiusKm, 0, Math.PI * 2, false, 0);
      const pts = curve.getPoints(96).map(p => new THREE.Vector3(p.x, 0.02, p.y));
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      this.ringGroup.add(new THREE.Line(geo, mat));

      const label = makeLabelSprite(`${nm}NM`, "#6b4a18", 54, 500);
      label.scale.set(7, 2.6, 1);
      label.position.set(0.6, 0.4, -radiusKm + 1.2);
      this.floorGroup.add(label);
      this._ringLabels.push(label);
    }
  }

  configure(cfg){
    this.config = { ...this.config, ...cfg };
    this._rebuildRings();
    const maxR = Math.max(...this.config.ringsNm.map(n => n * 1.852), 40);
    for (const { sprite, dx, dz } of this._compassLabels){
      sprite.position.set(dx * (maxR + 10), 1, dz * (maxR + 10));
    }
  }

  // -- aircraft ------------------------------------------------------------

  _ensureAircraft(hex){
    if (this.aircraftMeshes.has(hex)) return this.aircraftMeshes.get(hex);

    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(this._chevronGeo, mat);
    this.scene.add(mesh);

    const stalkMat = new THREE.LineBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.28 });
    const stalk = new THREE.Line(new THREE.BufferGeometry(), stalkMat);
    this.scene.add(stalk);

    const trailMat = new THREE.LineBasicMaterial({ color: 0xffb020, transparent: true, opacity: 0.35 });
    const trail = new THREE.Line(new THREE.BufferGeometry(), trailMat);
    this.scene.add(trail);

    const entry = { mesh, mat, stalk, stalkMat, trail, trailMat, trailPositions: [] };
    this.aircraftMeshes.set(hex, entry);
    return entry;
  }

  /**
   * aircraftArray items: { hex, eastKm, northKm, altFt, headingDeg, emergency }
   */
  updateAircraft(aircraftArray){
    const seen = new Set();
    const exagKm = this.config.exaggeration;

    for (const ac of aircraftArray){
      seen.add(ac.hex);
      const entry = this._ensureAircraft(ac.hex);
      const upKm = Math.max((ac.altFt * 0.0003048) * exagKm, 0.05);
      const groundPos = new THREE.Vector3(ac.eastKm, 0, -ac.northKm);
      const pos = new THREE.Vector3(ac.eastKm, upKm, -ac.northKm);

      const color = altitudeColor(ac.altFt, ac.emergency);
      const isSelected = ac.hex === this.selectedHex;

      entry.mesh.position.copy(pos);
      entry.mesh.rotation.y = typeof ac.headingDeg === "number" ? -THREE.MathUtils.degToRad(ac.headingDeg) : 0;
      entry.mesh.scale.setScalar(isSelected ? 2.1 : 1.3);
      entry.mat.color.copy(isSelected ? new THREE.Color(0x5fd0e8) : color);

      entry.stalk.geometry.setFromPoints([groundPos, pos]);
      entry.stalkMat.color.copy(color);

      if (this.config.showTrails){
        entry.trailPositions.push(pos.clone());
        if (entry.trailPositions.length > 24) entry.trailPositions.shift();
        entry.trail.geometry.setFromPoints(entry.trailPositions);
        entry.trailMat.color.copy(color);
        entry.trail.visible = entry.trailPositions.length > 1;
      } else {
        entry.trail.visible = false;
      }
    }

    // remove stale aircraft no longer present
    for (const [hex, entry] of this.aircraftMeshes.entries()){
      if (!seen.has(hex)){
        this.scene.remove(entry.mesh);
        this.scene.remove(entry.stalk);
        this.scene.remove(entry.trail);
        entry.mat.dispose();
        entry.stalkMat.dispose();
        entry.trailMat.dispose();
        entry.stalk.geometry.dispose();
        entry.trail.geometry.dispose();
        this.aircraftMeshes.delete(hex);
      }
    }
  }

  setSelected(hex){
    this.selectedHex = hex;
  }

  focusOn(hex){
    const entry = this.aircraftMeshes.get(hex);
    if (!entry) return;
    this.controls.target.lerp(entry.mesh.position, 1);
  }

  recenter(){
    this.camera.position.copy(this._defaultCamPos);
    this.controls.target.set(0, 0, 0);
    this.controls.update();
  }

  resize(){
    const w = window.innerWidth, h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  _animate(){
    requestAnimationFrame(this._animate);
    const dt = this._clock.getDelta();
    this.sweepGroup.rotation.y += dt * 0.5; // ~12.5s per revolution
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }
}
