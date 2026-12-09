import { reactive, watch } from "vue"
import * as THREE from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import { debounce } from "../yield.js"
import { FXAA_FRAGMENT, FXAA_VERTEX } from "../fxaa.js"
import { onSession, sessionSignal } from "../session.js"

// owns the render loop; hot-updating this module would start a second one
if (import.meta.hot) import.meta.hot.decline()

const FOV = 45
const GRID_COLOR = 0x444448

const view = reactive({
  ortho: false,
  wireframe: "off",
  grid: true
})

let renderer = null, canvas = null
const scene = new THREE.Scene()
// drawn over the finished frame; the wireframe override material never touches it
const overlayScene = new THREE.Scene()
// drawn under it, for the same reason: the sky is never wireframed or sliced
const skyScene = new THREE.Scene()
// near 2: at 0.1 far surfaces quantised to the same depth (distant z-fighting);
// walking never gets closer than ~4 units, so nothing visible clips
const perspCam = new THREE.PerspectiveCamera(FOV, 1, 2, 5000)
perspCam.position.set(-68, 50, -68)
const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 5000)
let camera = perspCam
let controls = null
let orthoHalfH = 40
let orthoManual = false

const contentRoots = new Set()
const animators = new Set()

// always three so materials compile once; disabled ones pushed out to infinity
export const SLICE_PLANES = [
  new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e9),
  new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e9),
  new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e9)
]

const wireMat = new THREE.MeshBasicMaterial({ wireframe: true, color: 0x9fd0ff })
wireMat.clippingPlanes = SLICE_PLANES

let skyGroup = null
let cloudsGroup = null
// ortho has no horizon, so the sky borrows a perspective camera framed to the
// same angle: switching cameras leaves it in place, and zoom acts like a lens
const skyCam = new THREE.PerspectiveCamera(FOV, 1, 2, 5000)

function skyCamera() {
  if (camera.isPerspectiveCamera) return camera
  const dist = Math.max(camera.position.distanceTo(controls.target), 1)
  const half = THREE.MathUtils.radToDeg(Math.atan(camera.top / (camera.zoom || 1) / dist))
  skyCam.fov = Math.min(Math.max(half * 2, 10), 100)
  skyCam.aspect = (canvas?.clientWidth || 1) / (canvas?.clientHeight || 1)
  skyCam.far = camera.far
  skyCam.position.copy(camera.position)
  skyCam.quaternion.copy(camera.quaternion)
  if (camera.view?.enabled) skyCam.setViewOffset(camera.view.fullWidth, camera.view.fullHeight, camera.view.offsetX, camera.view.offsetY, camera.view.width, camera.view.height)
  else skyCam.clearViewOffset()
  skyCam.updateProjectionMatrix()
  skyCam.updateMatrixWorld()
  return skyCam
}

function setSky(group) {
  skyGroup?.removeFromParent()
  skyGroup = group ?? null
  if (skyGroup) skyScene.add(skyGroup)
}

function setClouds(group) {
  cloudsGroup?.removeFromParent()
  cloudsGroup = group ?? null
  if (cloudsGroup) scene.add(cloudsGroup)
}

let compare = null
const setCompare = next => { compare = next ?? null }

let gridGroup = null
const gridVisible = () => view.grid && view.wireframe !== "wire"
const GRID_LINE = 0x333336

const GRID_VERTEX = `
  uniform vec2 corner;
  varying vec2 vCell;
  void main() {
    vCell = (position.xz - corner) / 16.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

const GRID_FRAGMENT = `
  uniform vec2 size;
  uniform vec2 crossAt;
  uniform vec3 lineColor;
  uniform vec3 crossColor;
  uniform sampler2D cave;
  varying vec2 vCell;
  float open(vec2 cell) {
    #ifdef CAVE
      return 1.0 - texture2D(cave, (clamp(cell, vec2(-1.0), size) + 1.5) / (size + 2.0)).r;
    #else
      return 1.0;
    #endif
  }
  const float thickness = 0.5;
  const float haze = 0.3;
  void main() {
    vec2 width = sqrt(dFdx(vCell) * dFdx(vCell) + dFdy(vCell) * dFdy(vCell));
    vec2 nearest = floor(vCell + 0.5);
    vec2 away = abs(vCell - nearest) / width;
    vec2 cover = clamp(min(away + 0.5, vec2(thickness * 0.5)) - max(away - 0.5, vec2(-thickness * 0.5)), 0.0, 1.0);
    vec2 inside = step(-width * 0.5, vCell) * step(vCell, size + width * 0.5);
    vec2 cell = clamp(floor(vCell), vec2(0.0), size - 1.0);
    cover.x *= inside.y * step(0.0, nearest.x) * step(nearest.x, size.x) * open(vec2(nearest.x - 1.0, cell.y)) * open(vec2(nearest.x, cell.y));
    cover.y *= inside.x * step(0.0, nearest.y) * step(nearest.y, size.y) * open(vec2(cell.x, nearest.y - 1.0)) * open(vec2(cell.x, nearest.y));
    float line = max(cover.x, cover.y);
    float crossing = max(cover.x * step(abs(nearest.x - crossAt.x), 0.5), cover.y * step(abs(nearest.y - crossAt.y), 0.5));
    float density = max(width.x, width.y);
    float share = min(thickness * density, 1.0);
    float mean = min(2.0 * share - share * share, haze) * inside.x * inside.y * open(cell);
    gl_FragColor = vec4(mix(lineColor, crossColor, crossing / max(line, 0.0001)), mix(line, mean, smoothstep(0.2, 0.4, density)));
    #include <colorspace_fragment>
  }
`

function makeRectGrid({ x, z, w, d, y }, inCave) {
  const x0 = x - 16, x1 = x + w * 16 + 16, z0 = z - 16, z1 = z + d * 16 + 16
  const geo = new THREE.BufferGeometry()
  geo.setAttribute("position", new THREE.Float32BufferAttribute([x0, y, z0, x1, y, z0, x0, y, z1, x1, y, z1], 3))
  geo.setIndex([0, 2, 1, 1, 2, 3])
  let mask = null
  if (inCave) {
    const cells = new Uint8Array((w + 2) * (d + 2) * 4)
    for (let j = -1; j <= d; j++) for (let i = -1; i <= w; i++) {
      if (inCave(x + i * 16 + 8, z + j * 16 + 8)) cells[((j + 1) * (w + 2) + i + 1) * 4] = 255
    }
    mask = new THREE.DataTexture(cells, w + 2, d + 2)
    mask.needsUpdate = true
  }
  const material = new THREE.ShaderMaterial({
    vertexShader: GRID_VERTEX,
    fragmentShader: GRID_FRAGMENT,
    defines: mask ? { CAVE: "" } : {},
    uniforms: {
      corner: { value: new THREE.Vector2(x, z) },
      size: { value: new THREE.Vector2(w, d) },
      crossAt: { value: new THREE.Vector2(Math.floor(w / 2), Math.floor(d / 2)) },
      lineColor: { value: new THREE.Color(GRID_LINE) },
      crossColor: { value: new THREE.Color(GRID_COLOR) },
      cave: { value: mask }
    },
    extensions: { derivatives: true },
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false
  })
  if (mask) material.addEventListener("dispose", () => mask.dispose())
  const plane = new THREE.Mesh(geo, material)
  plane.renderOrder = -1
  return plane
}

const CAVE_LINE = 0x3d5464
function makeCaveWire({ segments, y0, y1 }) {
  const P = []
  for (const [x0, z0, x1, z1] of segments) {
    P.push(x0, y0, z0, x1, y0, z1)
    P.push(x0, y1, z0, x1, y1, z1)
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute("position", new THREE.Float32BufferAttribute(P, 3))
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: CAVE_LINE }))
}

function makeNorth({ x, z, y, w, d }) {
  const nx = x + Math.floor(w / 2) * 16, x0 = nx - 2.5, x1 = nx + 2.5, zb = z - 3, zt = z - 9
  const geo = new THREE.BufferGeometry()
  geo.setAttribute("position", new THREE.Float32BufferAttribute([x0, y, zb, x0, y, zt, x0, y, zt, x1, y, zb, x1, y, zb, x1, y, zt], 3))
  const seg = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x62626a }))
  seg.userData = { at: new THREE.Vector3(nx, y, z - 6), showDist: 700 }
  return seg
}

function makeNameTag({ x, z, y, w, d, label }) {
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true }))
  spr.visible = false
  spr.position.set(x + Math.floor(w / 2) * 16, y + 6, z - 6)
  spr.userData = { at: spr.position, showDist: 450, fades: true, ready: false }
  drawNameTag(spr, label)
  return spr
}

async function drawNameTag(spr, label) {
  let mf, font
  try {
    mf = await import("../mcfont.js")
    font = await mf.getFont()
  } catch { return }
  const { measure, drawText } = mf
  const S = 4, pad = S * 2
  const c = document.createElement("canvas")
  c.width = Math.ceil(measure(font, label) * S) + pad * 2
  c.height = font.ch * S + pad * 2
  const ctx = c.getContext("2d")
  ctx.fillStyle = "#00000059"
  ctx.fillRect(0, 0, c.width, c.height)
  drawText(ctx, font, label, pad, pad, { scale: S })
  const tex = new THREE.CanvasTexture(c)
  tex.magFilter = THREE.NearestFilter
  spr.material.map = tex
  spr.material.needsUpdate = true
  const H = 7
  spr.scale.set(H * c.width / c.height, H, 1)
  spr.userData.ready = true
}

function makeHighlight() {
  const box = new THREE.Box3()
  const geo = new THREE.BufferGeometry()
  const pos = new THREE.BufferAttribute(new Float32Array(12 * 6), 3)
  pos.setUsage(THREE.DynamicDrawUsage)
  geo.setAttribute("position", pos)
  const mat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneMinusDstColorFactor,
    blendDst: THREE.ZeroFactor
  })
  const lines = new THREE.LineSegments(geo, mat)
  lines.userData.chrome = true
  lines.renderOrder = 999
  lines.frustumCulled = false
  lines.visible = false
  scene.add(lines)
  // [cornerBitmaskA, cornerBitmaskB, faceA, faceB], faces -x,+x,-y,+y,-z,+z;
  // an edge draws when either adjacent face looks at the camera
  const EDGES = [
    [0, 1, 2, 4], [2, 3, 3, 4], [4, 5, 2, 5], [6, 7, 3, 5],
    [0, 2, 0, 4], [1, 3, 1, 4], [4, 6, 0, 5], [5, 7, 1, 5],
    [0, 4, 0, 2], [1, 5, 1, 2], [2, 6, 0, 3], [3, 7, 1, 3]
  ]
  lines.onBeforeRender = (renderer, sc, cam) => {
    const vis = []
    for (let f = 0; f < 6; f++) {
      const axis = f >> 1, sign = f & 1 ? 1 : -1
      const plane = sign > 0 ? box.max.getComponent(axis) : box.min.getComponent(axis)
      vis[f] = sign * (cam.position.getComponent(axis) - plane) > 0
    }
    const a = pos.array
    let n = 0
    function put(ci) {
      a[n++] = ci & 1 ? box.max.x : box.min.x
      a[n++] = ci & 2 ? box.max.y : box.min.y
      a[n++] = ci & 4 ? box.max.z : box.min.z
    }
    for (const [c1, c2, f1, f2] of EDGES) {
      if (vis[f1] || vis[f2]) {
        put(c1)
        put(c2)
      }
    }
    geo.setDrawRange(0, n / 3)
    pos.needsUpdate = true
  }
  return {
    show(b) {
      box.copy(b)
      lines.visible = true
    },
    hide() { lines.visible = false }
  }
}

function makeOutline() {
  const geo = new THREE.BufferGeometry()
  let pos = new THREE.BufferAttribute(new Float32Array(0), 3)
  geo.setAttribute("position", pos)
  const mat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneMinusDstColorFactor,
    blendDst: THREE.ZeroFactor
  })
  const lines = new THREE.LineSegments(geo, mat)
  lines.userData.chrome = true
  lines.renderOrder = 999
  lines.frustumCulled = false
  lines.visible = false
  scene.add(lines)
  const EDGES = [
    [0, 1], [2, 3], [4, 5], [6, 7],
    [0, 2], [1, 3], [4, 6], [5, 7],
    [0, 4], [1, 5], [2, 6], [3, 7]
  ]
  return {
    show(boxes) {
      if (!boxes.length) return this.hide()
      const need = boxes.length * EDGES.length * 2 * 3
      if (pos.array.length < need) {
        pos = new THREE.BufferAttribute(new Float32Array(need), 3)
        pos.setUsage(THREE.DynamicDrawUsage)
        geo.setAttribute("position", pos)
      }
      const a = pos.array
      let n = 0
      for (const box of boxes) {
        const put = ci => {
          a[n++] = ci & 1 ? box.max.x : box.min.x
          a[n++] = ci & 2 ? box.max.y : box.min.y
          a[n++] = ci & 4 ? box.max.z : box.min.z
        }
        for (const [c1, c2] of EDGES) {
          put(c1)
          put(c2)
        }
      }
      geo.setDrawRange(0, n / 3)
      pos.needsUpdate = true
      lines.visible = true
    },
    hide() { lines.visible = false }
  }
}

// ortho "zoom" moves no closer, so divide it out
function updateGridLabels() {
  for (const g of [gridGroup, compare?.leftGrid()]) if (g) updateLabelsOf(g)
}

function updateLabelsOf(group) {
  for (const o of group.children) {
    const u = o.userData
    if (!u.showDist) continue
    const dist = camera.position.distanceTo(u.at) / (camera.zoom || 1)
    if (u.fades) {
      if (!u.ready) { o.visible = false; continue }
      const f = Math.min(Math.max((u.showDist - dist) / (u.showDist * 0.15), 0), 1)
      o.visible = f > 0
      o.material.opacity = f
    } else o.visible = dist < u.showDist
  }
}

let gridRects = []

// compare adopts the outgoing build's grid instead of disposing it
function takeGrid() {
  const taken = gridGroup ? { group: gridGroup, rects: gridRects } : null
  gridGroup = null
  gridRects = []
  return taken
}

function disposeGrid(group) {
  if (!group) return
  group.removeFromParent()
  group.traverse(o => {
    o.geometry?.dispose()
    o.material?.map?.dispose?.()
    o.material?.dispose?.()
  })
}

const setGridOffset = (dx = 0, dy = 0, dz = 0) => { if (gridGroup) gridGroup.position.set(dx, dy, dz) }

// rects x/z/y are world units, w/d are blocks; cave is world units
function setGrids(rects, cave = null) {
  gridRects = rects.map(r => ({ x0: r.x, z0: r.z, x1: r.x + r.w * 16, z1: r.z + r.d * 16, y: r.y ?? 0, label: r.label }))
  if (gridGroup) {
    gridGroup.removeFromParent()
    gridGroup.traverse(o => {
      o.geometry?.dispose()
      o.material?.map?.dispose?.()
      o.material?.dispose?.()
    })
  }
  gridGroup = new THREE.Group()
  gridGroup.userData.chrome = true
  gridGroup.visible = gridVisible()
  for (const r of rects) {
    gridGroup.add(makeRectGrid(r, cave?.has))
    gridGroup.add(r.label ? makeNameTag(r) : makeNorth(r))
  }
  if (cave) gridGroup.add(makeCaveWire(cave))
  scene.add(gridGroup)
  refreshSphere()
}

const _bb = new THREE.Box3()
function sceneBounds() {
  _bb.makeEmpty()
  for (const r of contentRoots) _bb.expandByObject(r)
  if (_bb.isEmpty()) {
    if (gridRects.length) {
      for (const r of gridRects) {
        _bb.expandByPoint(new THREE.Vector3(r.x0, r.y, r.z0))
        _bb.expandByPoint(new THREE.Vector3(r.x1, r.y + 16, r.z1))
      }
    } else {
      _bb.set(new THREE.Vector3(-8, -8, -8), new THREE.Vector3(8, 8, 8))
    }
  }
  return _bb
}

const sceneSphere = new THREE.Sphere(new THREE.Vector3(), 300)
const CLOUD_FADE = 2048 * 16 + 1000
const refreshSphere = () => sceneBounds().getBoundingSphere(sceneSphere)
function updateClips() {
  const cloudFar = cloudsGroup?.visible ? camera.position.distanceTo(cloudsGroup.children[0].position) + CLOUD_FADE : 0
  const far = Math.max((camera.position.distanceTo(sceneSphere.center) + sceneSphere.radius) * 1.2, 5000, cloudFar)
  if (Math.abs(camera.far - far) > far * 0.01) {
    camera.far = far
    camera.updateProjectionMatrix()
  }
}

function updateProjection() {
  const aspect = (canvas?.clientWidth || 1) / (canvas?.clientHeight || 1)
  if (camera.isPerspectiveCamera) camera.aspect = aspect
  else {
    camera.top = orthoHalfH; camera.bottom = -orthoHalfH
    camera.left = -orthoHalfH * aspect; camera.right = orthoHalfH * aspect
  }
  camera.updateProjectionMatrix()
}

function setOrtho(on, halfH) {
  const to = on ? orthoCam : perspCam
  if (to !== camera) {
    to.position.copy(camera.position)
    to.up.copy(camera.up)
    to.zoom = camera.zoom
    camera = to
    controls.object = to
  }
  if (on) orthoHalfH = halfH ?? camera.position.distanceTo(controls.target) * Math.tan(THREE.MathUtils.degToRad(FOV / 2))
  updateProjection()
  controls.update()
  view.ortho = on
}

function fit() {
  if (!contentRoots.size) return
  const sphere = sceneBounds().getBoundingSphere(new THREE.Sphere())
  sceneSphere.copy(sphere)
  const radius = Math.max(sphere.radius, 8)
  const dist = radius / Math.tan(THREE.MathUtils.degToRad(FOV / 2)) * 1.1
  camera.up.set(0, 1, 0)
  camera.zoom = 1
  camera.position.copy(sphere.center).addScaledVector(new THREE.Vector3(-34, 25, -34).normalize(), dist)
  controls.target.copy(sphere.center)
  camera.lookAt(sphere.center)
  orthoHalfH = radius * 1.1
  updateProjection()
  controls.update()
}

// the end portal shader assumes a square viewport; Aspect squashes the pattern back
function syncAspect() {
  const aspect = (canvas?.clientWidth || 1) / (canvas?.clientHeight || 1)
  scene.traverse(o => {
    for (const mat of [].concat(o.material ?? [])) {
      if (mat?.uniforms?.Aspect) mat.uniforms.Aspect.value = aspect
    }
  })
}

// also check the buffer itself: browsers can shrink or drop a hidden tab's backing store
let sizeW = 0, sizeH = 0, needResize = true
function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight
  const ratio = Math.min(window.devicePixelRatio, 2)
  if (w !== sizeW || h !== sizeH || renderer.getPixelRatio() !== ratio || canvas.width !== Math.floor(w * ratio)) {
    sizeW = w
    sizeH = h
    renderer.setPixelRatio(ratio)
    renderer.setSize(w, h, false)
    updateProjection()
    syncAspect()
  }
}
// clientWidth reads force layout, so the per-frame path avoids them: the
// observer flags real size changes and the buffer check runs on cached sizes
function resizeIfNeeded() {
  const ratio = Math.min(window.devicePixelRatio, 2)
  if (needResize || renderer.getPixelRatio() !== ratio || canvas.width !== Math.floor(sizeW * ratio)) {
    needResize = false
    resize()
  }
}

let shooting = false

// preset directions from the target to the camera, at 30 degrees elevation
const SHOT_ANGLES = (() => {
  const y = 0.5, h = Math.sqrt(3) / 2, c = h / Math.SQRT2
  return {
    south: [0, y, h], north: [0, y, -h], east: [h, y, 0], west: [-h, y, 0],
    southeast: [c, y, c], southwest: [-c, y, c], northeast: [c, y, -c], northwest: [-c, y, -c],
    top: [0.0001, 1, 0.0001]
  }
})()

// the same probe the lib uses for its atlas: a canvas silently caps its size,
// so draw at the far edge and check the pixel survived
let canvas2DMax = 0
function max2DCanvas() {
  if (canvas2DMax) return canvas2DMax
  canvas2DMax = 4096
  for (const size of [32768, 16384, 8192]) {
    try {
      const c = document.createElement("canvas")
      c.width = size
      c.height = 1
      const ctx = c.getContext("2d")
      ctx.fillRect(size - 1, 0, 1, 1)
      if (ctx.getImageData(size - 1, 0, 1, 1).data[3] === 255) {
        canvas2DMax = size
        break
      }
    } catch {}
  }
  return canvas2DMax
}

// aa renders double, so the raw 2d canvas caps the deliverable size at half its max
const maxShotSize = aa => Math.floor(max2DCanvas() / (aa ? 2 : 1))
const SHOT_TILE = 4096

function alphaBounds(image) {
  const d = image.data, w = image.width, h = image.height
  let minX = w, minY = h, maxX = -1, maxY = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (d[(y * w + x) * 4 + 3]) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  return maxX < 0 ? null : { minX, minY, maxX, maxY }
}

// one frame on the live canvas, sized so the image's widest side lands on
// `size` (double with aa, then halved), captured before the next rAF restores
// the real pixel ratio. crop trims the finished image to its own pixels, so it
// can never cut into anything that rendered
function renderShot({ size = 1920, aa = false, angle = "current", crop = false, sky = false } = {}) {
  if (!renderer || !canvas || released) return null
  const savedPos = camera.position.clone()
  const savedQuat = camera.quaternion.clone()
  const savedSky = skyGroup
  if (!sky) skyGroup = null
  const cloudsShown = cloudsGroup?.visible ?? false
  if (!sky && cloudsGroup) cloudsGroup.visible = false
  shooting = true
  const hidden = []
  scene.traverse(o => {
    if (o.userData.chrome && o.visible) {
      o.visible = false
      hidden.push(o)
    }
  })
  const dir = SHOT_ANGLES[angle]
  if (dir) {
    const dist = Math.max(camera.position.distanceTo(controls.target), 1)
    camera.position.copy(controls.target).addScaledVector(new THREE.Vector3(...dir).normalize(), dist)
    camera.lookAt(controls.target)
  }
  camera.updateMatrixWorld(true)
  const factor = aa ? 2 : 1
  const scale = size / Math.max(sizeW, sizeH, 1) * factor
  const fullW = Math.max(1, Math.round(sizeW * scale))
  const fullH = Math.max(1, Math.round(sizeH * scale))
  const raw = document.createElement("canvas")
  raw.width = fullW
  raw.height = fullH
  const rawCtx = raw.getContext("2d")
  let out = raw
  const trim = crop && !skyGroup
  try {
    rawCtx.fillRect(fullW - 1, fullH - 1, 1, 1)
    if (rawCtx.getImageData(fullW - 1, fullH - 1, 1, 1).data[3] !== 255) throw new Error(`the browser can't make a ${fullW}x${fullH} image`)
    rawCtx.clearRect(fullW - 1, fullH - 1, 1, 1)
    renderer.setPixelRatio(1)
    renderer.setSize(fullW, fullH, false)
    const gl = renderer.getContext()
    // webgl caps the drawing buffer's area as well as its sides, and shrinks it silently
    const tile = gl.drawingBufferWidth === fullW && gl.drawingBufferHeight === fullH ? Math.max(fullW, fullH) : SHOT_TILE
    for (let y = 0; y < fullH; y += tile) {
      for (let x = 0; x < fullW; x += tile) {
        const width = Math.min(tile, fullW - x), height = Math.min(tile, fullH - y)
        renderer.setSize(width, height, false)
        if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) throw new Error(`the browser only allowed a ${gl.drawingBufferWidth}x${gl.drawingBufferHeight} tile of ${width}x${height}`)
        camera.setViewOffset(fullW, fullH, x, y, width, height)
        drawScene({ x, width, height, scale })
        rawCtx.drawImage(canvas, 0, 0, width, height, x, y, width, height)
      }
    }
    if (aa) {
      out = document.createElement("canvas")
      out.width = Math.max(1, Math.round(fullW / factor))
      out.height = Math.max(1, Math.round(fullH / factor))
      const ctx = out.getContext("2d")
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = "high"
      ctx.drawImage(raw, 0, 0, fullW, fullH, 0, 0, out.width, out.height)
    }
  } finally {
    camera.clearViewOffset()
    for (const o of hidden) o.visible = true
    shooting = false
    skyGroup = savedSky
    if (cloudsGroup) cloudsGroup.visible = cloudsShown
    if (dir) {
      camera.position.copy(savedPos)
      camera.quaternion.copy(savedQuat)
      camera.updateMatrixWorld(true)
    }
    needResize = true
  }
  if (trim) {
    const rect = alphaBounds(out.getContext("2d").getImageData(0, 0, out.width, out.height))
    if (rect && (rect.minX || rect.minY || rect.maxX < out.width - 1 || rect.maxY < out.height - 1)) {
      const trimmed = document.createElement("canvas")
      trimmed.width = rect.maxX - rect.minX + 1
      trimmed.height = rect.maxY - rect.minY + 1
      trimmed.getContext("2d").drawImage(out, -rect.minX, -rect.minY)
      out = trimmed
    }
  }
  return new Promise(resolve => out.toBlob(resolve, "image/png"))
}

let loseExt = null, released = false

function releaseContext() {
  if (released || !renderer) return
  loseExt ??= renderer.getContext().getExtension("WEBGL_lose_context")
  if (!loseExt) return
  released = true
  loseExt.loseContext()
}

const releaseSoon = debounce(releaseContext, 2000)
let frameId = 0, resizeWatch = null, visibilityWatch = null

function watchVisibility() {
  if (typeof IntersectionObserver === "undefined") return
  visibilityWatch = new IntersectionObserver(([entry]) => {
    releaseSoon.cancel()
    if (!entry.isIntersecting) return releaseSoon()
    if (!released) return
    released = false
    loseExt.restoreContext()
  }, { threshold: 0 })
  visibilityWatch.observe(canvas)
}

function teardown() {
  cancelAnimationFrame(frameId)
  resizeWatch?.disconnect()
  visibilityWatch?.disconnect()
  releaseSoon.cancel()
  controls.dispose()
  smooth.dispose()
  renderer.dispose()
  renderer.forceContextLoss()
  renderer = canvas = controls = smooth = touches = loseExt = resizeWatch = visibilityWatch = null
  released = false
  needResize = true
  sizeW = sizeH = 0
}

onSession(() => {
  Object.assign(view, { ortho: false, wireframe: "off", grid: true })
  camera = perspCam
  orthoManual = false
  perspCam.position.set(-68, 50, -68)
  watch(() => view.wireframe, () => {
    if (gridGroup) gridGroup.visible = gridVisible()
  })
  watch(() => view.grid, () => { if (gridGroup) gridGroup.visible = gridVisible() })
})

const embedded = (() => {
  try {
    return window.self !== window.top
  } catch {
    return true
  }
})()

let touches = null

function gateInput() {
  if (!controls) return
  const live = !embedded || document.activeElement === canvas
  controls.enableZoom = live
  controls.touches.ONE = live ? touches.ONE : null
  controls.touches.TWO = live ? touches.TWO : null
  canvas.style.touchAction = live ? "none" : "pan-y"
}

function init(canvasEl) {
  const signal = sessionSignal()
  canvas = canvasEl
  renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false })
  renderer.debug.checkShaderErrors = false
  // three re-asks for WEBGL_multi_draw on every BatchedMesh draw and warns when
  // it's missing, so Firefox logs once per door batch per frame
  const ext = renderer.extensions
  if (!ext.has("WEBGL_multi_draw")) {
    const get = ext.get.bind(ext)
    ext.get = name => name === "WEBGL_multi_draw" ? null : get(name)
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.localClippingEnabled = true
  smooth = createSmoothing()
  controls = new OrbitControls(camera, canvas)
  controls.enableDamping = true
  controls.addEventListener("start", () => { if (camera === orthoCam && !orthoManual) setOrtho(false) })
  touches = { ...controls.touches }
  canvas.tabIndex = -1
  let downAt = null
  canvas.addEventListener("pointerdown", e => {
    if (e.pointerType === "touch") downAt = [e.clientX, e.clientY]
    else canvas.focus({ preventScroll: true })
  }, { signal })
  canvas.addEventListener("pointerup", e => {
    if (e.pointerType !== "touch" || !downAt) return
    if (Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 10) canvas.focus({ preventScroll: true })
    downAt = null
  }, { signal })
  canvas.addEventListener("focus", gateInput, { signal })
  canvas.addEventListener("blur", gateInput, { signal })
  gateInput()
  setGrids([{ x: -128, z: -128, y: -8.01, w: 16, d: 16 }])
  resizeWatch = new ResizeObserver(() => { needResize = true })
  resizeWatch.observe(canvas)
  watchVisibility()
  signal.addEventListener("abort", teardown, { once: true })

  let lastT = performance.now()
  frameId = requestAnimationFrame(function frame() {
    frameId = requestAnimationFrame(frame)
    const now = performance.now()
    const dt = (now - lastT) / 1000
    lastT = now
    if (released) return
    resizeIfNeeded()
    if (!walkUpdate?.(dt)) controls.update()
    updateClips()
    updateGridLabels()
    for (const a of animators) a.update()
    drawScene()
    smooth()
  })
}

let smooth = null

function createSmoothing() {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 3, -1, -1, 3]), 2))
  geometry.boundingSphere = new THREE.Sphere()
  const material = new THREE.RawShaderMaterial({ vertexShader: FXAA_VERTEX, fragmentShader: FXAA_FRAGMENT, uniforms: { scene: { value: null }, pixel: { value: new THREE.Vector2() } }, blending: THREE.NoBlending, depthTest: false, depthWrite: false })
  const pass = new THREE.Mesh(geometry, material)
  pass.frustumCulled = false
  const passScene = new THREE.Scene()
  passScene.add(pass)
  const passCamera = new THREE.Camera()
  const origin = new THREE.Vector2()
  let texture = null
  function draw() {
    const gl = renderer.getContext()
    const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight
    if (texture?.image.width !== width || texture?.image.height !== height) {
      texture?.dispose()
      texture = new THREE.FramebufferTexture(width, height)
      texture.magFilter = THREE.LinearFilter
      texture.minFilter = THREE.LinearFilter
      material.uniforms.scene.value = texture
      material.uniforms.pixel.value.set(1 / width, 1 / height)
    }
    renderer.copyFramebufferToTexture(origin, texture)
    renderer.autoClear = false
    renderer.render(passScene, passCamera)
    renderer.autoClear = true
  }
  draw.dispose = () => {
    texture?.dispose()
    geometry.dispose()
    material.dispose()
  }
  return draw
}

function drawPass() {
  scene.overrideMaterial = view.wireframe === "wire" ? wireMat : null
  renderer.render(scene, camera)
  if (view.wireframe === "overlay") {
    scene.overrideMaterial = wireMat
    const grids = [gridGroup, compare?.leftGrid()].filter(Boolean)
    const was = grids.map(g => g.visible)
    for (const g of grids) g.visible = false
    renderer.render(scene, camera)
    grids.forEach((g, i) => g.visible = was[i])
  }
  scene.overrideMaterial = null
  if (overlayScene.children.length && !shooting) renderer.render(overlayScene, camera)
}

function drawScene(frame = { x: 0, width: sizeW, height: sizeH, scale: 1 }) {
  renderer.autoClear = false
  renderer.clear()
  if (skyGroup) renderer.render(skyScene, skyCamera())
  if (compare) {
    const left = compare.left(), right = compare.right(), leftGrid = compare.leftGrid()
    const x = Math.min(Math.max(Math.round(sizeW * compare.split() * frame.scale) - frame.x, 0), frame.width)
    const grid = gridVisible() && !shooting
    const view = compare.view?.() ?? "slide"
    const show = isLeft => {
      if (left) left.visible = isLeft
      if (right) right.visible = !isLeft
      if (leftGrid) leftGrid.visible = grid && isLeft
      if (gridGroup) gridGroup.visible = grid && !isLeft
    }
    if (view !== "slide") {
      show(view === "before")
      drawPass()
    } else {
      renderer.setScissorTest(true)
      for (const [side, from, width] of [["left", 0, x], ["right", x, frame.width - x]]) {
        if (width <= 0) continue
        show(side === "left")
        renderer.setScissor(from, 0, width, frame.height)
        drawPass()
      }
      renderer.setScissorTest(false)
    }
    if (left) left.visible = true
    if (right) right.visible = true
    if (leftGrid) leftGrid.visible = false
    if (gridGroup) gridGroup.visible = grid
  } else {
    drawPass()
  }
  renderer.autoClear = true
}

let walkUpdate = null
const setWalkUpdate = fn => { walkUpdate = fn }

function setOrthoManual(on) {
  orthoManual = on
  setOrtho(on)
}

export function useScene() {
  return {
    view, scene, overlayScene, init, fit, setGrids, sceneBounds, setOrtho, setOrthoManual, setSky, setClouds, setCompare,
    takeGrid, disposeGrid, setGridOffset, renderShot, maxShotSize, refreshBounds: refreshSphere,
    makeHighlight,
    makeOutline,
    getGridRects: () => gridRects,
    contentRoots, animators, perspCam, FOV, updateProjection, setWalkUpdate, syncAspect,
    get camera() { return camera },
    get controls() { return controls },
    get canvas() { return canvas },
    get renderer() { return renderer }
  }
}
