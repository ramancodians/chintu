import {
  AmbientLight,
  AnimationMixer,
  Box3,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  OrthographicCamera,
  Scene,
  Vector3,
  WebGLRenderer,
  SRGBColorSpace,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const stage = document.querySelector('canvas');
const params = new URLSearchParams(location.search);
let selected = params.get('clip') || 'Idle';
let player,
  clips = [],
  action,
  hidden = false;
let renderer,
  scene,
  camera,
  frame = 0,
  previous = 0;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
function draw() {
  frame = 0;
  if (!player || hidden || document.hidden) return;
  const now = performance.now();
  const elapsed = previous ? Math.min((now - previous) / 1000, 0.1) : 0;
  previous = now;
  player.update(reduced.matches ? 0 : elapsed);
  renderer.render(scene, camera);
  if (!reduced.matches) frame = requestAnimationFrame(draw);
}
function refresh() {
  cancelAnimationFrame(frame);
  previous = 0;
  draw();
}
function play(name) {
  selected = name;
  if (/^(Idle|Wave|Walk|Think|Call|ReadLedger|Paint|Code|Write|Listen|Present|Celebrate)$/.test(name)) {
    document.body.style.setProperty('--still', 'url(' + name + '.png)');
  }
  if (!player) return;
  const clip =
    clips.find((item) => item.name === name) || clips.find((item) => item.name === 'Idle') || clips[0];
  if (!clip) return;
  const next = player.clipAction(clip);
  if (action !== next) {
    // Prop bones control tool visibility. Switching without blending avoids partially visible tools.
    if (action) action.stop();
    next.reset().play();
    if (reduced.matches) next.time = clip.duration * 0.35;
    action = next;
  }
  refresh();
}
window.chintuStage = {
  play,
  visible(value) {
    hidden = !value;
    refresh();
  },
  names() {
    return clips.map((clip) => clip.name);
  },
};
document.addEventListener('visibilitychange', refresh);
reduced.addEventListener('change', () => play(selected));
function unavailable() {
  document.documentElement.dataset.state = 'fallback';
  stage.hidden = true;
  parent !== window && parent.postMessage({ type: 'chintu-stage-unavailable' }, location.origin);
}
async function start() {
  renderer = new WebGLRenderer({
    canvas: stage,
    antialias: true,
    alpha: false,
    powerPreference: 'low-power',
  });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  scene = new Scene();
  scene.background = new Color(0xffffff);
  scene.add(new HemisphereLight(0xfffaf0, 0xe5ddce, 1.65), new AmbientLight(0xffffff, 0.45));
  const key = new DirectionalLight(0xfff4da, 2.3);
  key.position.set(3, 5, 4);
  scene.add(key);
  const gltf = await new GLTFLoader().loadAsync('chintu.glb');
  const body = new Group();
  body.add(gltf.scene);
  scene.add(body);
  clips = gltf.animations;
  player = new AnimationMixer(gltf.scene);
  playInitialPose();
  const bounds = new Box3().setFromObject(gltf.scene, true);
  const size = bounds.getSize(new Vector3());
  const center = bounds.getCenter(new Vector3());
  if (bounds.isEmpty()) throw new Error('Empty character model');
  const height = Math.max(size.y, 1e-3);
  camera = new OrthographicCamera(-1, 1, 1, -1, 0.001, Math.max(50, height * 20));
  camera.position.copy(center).add(new Vector3(0, height * 0.06, height * 3));
  camera.lookAt(center);
  function resize() {
    const width = Math.max(1, stage.clientWidth),
      pixels = Math.max(1, stage.clientHeight);
    const aspect = width / pixels,
      half = Math.max(height * 0.61, (size.x * 0.59) / aspect);
    camera.left = -half * aspect;
    camera.right = half * aspect;
    camera.top = half;
    camera.bottom = -half;
    camera.updateProjectionMatrix();
    renderer.setSize(width, pixels, false);
    refresh();
  }
  new ResizeObserver(resize).observe(stage);
  resize();
  play(selected);
  document.documentElement.dataset.state = 'ready';
  if (parent !== window)
    parent.postMessage({ type: 'chintu-stage-ready', clips: clips.map((c) => c.name) }, location.origin);
  function playInitialPose() {
    const idle = clips.find((clip) => clip.name === 'Idle');
    if (idle) {
      action = player.clipAction(idle).play();
      player.update(0);
    }
    gltf.scene.updateMatrixWorld(true);
  }
}
stage.addEventListener('webglcontextlost', (event) => {
  event.preventDefault();
  hidden = true;
  refresh();
  unavailable();
});
start().catch(unavailable);
