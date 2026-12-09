import { reactive, readonly, shallowRef, watch } from "vue"
import * as THREE from "three"
import { loadLibrary } from "../lib.js"
import { usePacks } from "./usePacks.js"
import { useScene } from "./useScene.js"
import { useSlicers } from "./useSlicers.js"
import { useLock } from "./useLock.js"
import { debounce, yieldTask } from "../yield.js"
import { exportScene } from "../export.js"
import { makeSignTexts, plainText } from "../signs.js"
import { JIGSAW, STRUCT_VOID, parseState } from "../transforms.js"
import { isInspectable, readTrialSpawnerConfig } from "../loot.js"
import { getFont, measure, drawText } from "../mcfont.js"
import { drawFakeMap, prepareFakeMapArea, randomiseFakeMapWorld } from "../mapgen.js"
import { useWorld } from "./useWorld.js"
import { useBooks } from "./useBooks.js"
import { minimal } from "../minimal.js"
import { loadStateCache, saveStateCache } from "../stateCache.js"
import { SOFT_BLOCKS, HARD_BLOCKS, bellRingDir } from "../streamShared.js"
import { renderSpawnEgg } from "../iconRender.js"
import { ensureRaw, derive, blockAt as blockObject, RawBuilder } from "../blocklist.js"
import { onSession, sessionActive, sessionSignal } from "../session.js"

// stateful singleton (live scene root, handles, watchers): hot updates must
// full-reload, never re-execute alongside the old instance
if (import.meta.hot) import.meta.hot.decline()

const packs = usePacks()
const sceneApi = useScene()
const { lock } = useLock()

// structure_void deliberately not air here: unlike the game we render it as
// its particle icon (when technical blocks are on) so it can be seen
const AIR = /(^|:)(air|cave_air|void_air)$/

const LEGACY_RENAMES = {
  grass: "short_grass",
  grass_path: "dirt_path",
  chain: "iron_chain",
  sign: "oak_sign",
  wall_sign: "oak_wall_sign"
}
let legacyNames = new Map()

async function resolveLegacyNames(structure, lib, assets) {
  legacyNames = new Map()
  for (const entry of structure.palette) {
    const raw = entry?.id
    if (!raw || legacyNames.has(raw)) continue
    const stripped = raw.replace("minecraft:", "")
    const renamed = LEGACY_RENAMES[stripped]
    if (!renamed) continue
    legacyNames.set(raw, await lib.readFile(assets, `assets/minecraft/blockstates/${stripped}.json`) ? raw : renamed)
  }
}

const SB = /(^|:)structure_block$/
function stripStructureBlocks(structure) {
  const raw = structure.raw
  function isTech(state) {
    const n = structure.palette[state]?.id || ""
    return JIGSAW.test(n) || SB.test(n)
  }
  let found = false
  for (let i = 0; i < raw.length; i += 4) if (isTech(raw[i])) { found = true; break }
  if (!found) return structure
  const palette = structure.palette.slice()
  const idx = new Map()
  function stateFor(e) {
    const key = e.id + "|" + JSON.stringify(e.properties ?? null)
    let i = idx.get(key)
    if (i === undefined) {
      i = palette.findIndex(pe => pe.id === e.id && sameProps(pe.properties, e.properties))
      if (i < 0) { i = palette.length; palette.push(e) }
      idx.set(key, i)
    }
    return i
  }
  const rb = new RawBuilder(raw.length >> 2)
  for (let i = 0, bi = 0; i < raw.length; i += 4, bi++) {
    const st = raw[i]
    const nbt = structure.blockNbt.get(bi)
    if (!isTech(st)) { rb.push(st, raw[i + 1], raw[i + 2], raw[i + 3], nbt); continue }
    if (JIGSAW.test(structure.palette[st].id)) {
      const fs = parseState(typeof nbt?.final_state === "string" ? nbt.final_state : "")
      if (!AIR.test(fs.id)) rb.push(stateFor(fs), raw[i + 1], raw[i + 2], raw[i + 3])
    }
  }
  return derive(structure, rb.finish(), rb.nbt, { palette })
}

function fillStructureVoids(structure) {
  if (!state.structureVoids || structure.worldOrigin) return structure
  const [sx, sy, sz] = structure.size ?? []
  if (!(sx > 0 && sy > 0 && sz > 0)) return structure
  if (structure.__voids) return fillListedVoids(structure, structure.__voids)
  const boxes = structure.__parts?.length
    ? structure.__parts.map(p => ({ off: p.off, size: p.size }))
    : [{ off: [0, 0, 0], size: [sx, sy, sz] }]
  let inBoxes = 0
  for (const b of boxes) inBoxes += b.size[0] * b.size[1] * b.size[2]
  const vol = sx * sy * sz
  const raw = structure.raw
  if (raw.length >> 2 >= inBoxes) return structure
  const filled = new Uint8Array(vol)
  for (let i = 0; i < raw.length; i += 4) {
    const x = raw[i + 1], y = raw[i + 2], z = raw[i + 3]
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return structure
    filled[(z * sy + y) * sx + x] = 1
  }
  const palette = structure.palette.slice()
  let voidState = palette.findIndex(e => STRUCT_VOID.test(e?.id ?? ""))
  if (voidState < 0) voidState = palette.push({ id: "minecraft:structure_void" }) - 1
  const rb = new RawBuilder((raw.length >> 2) + inBoxes)
  for (let i = 0, bi = 0; i < raw.length; i += 4, bi++) {
    rb.push(raw[i], raw[i + 1], raw[i + 2], raw[i + 3], structure.blockNbt.get(bi))
  }
  for (const b of boxes) {
    const x0 = Math.max(0, b.off[0]), y0 = Math.max(0, b.off[1]), z0 = Math.max(0, b.off[2])
    const x1 = Math.min(sx, b.off[0] + b.size[0]), y1 = Math.min(sy, b.off[1] + b.size[1]), z1 = Math.min(sz, b.off[2] + b.size[2])
    for (let z = z0; z < z1; z++) for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const k = (z * sy + y) * sx + x
      if (filled[k]) continue
      filled[k] = 1
      rb.push(voidState, x, y, z)
    }
  }
  return derive(structure, rb.finish(), rb.nbt, { palette })
}

function fillListedVoids(structure, voids) {
  if (!voids.length) return structure
  const [sx, sy, sz] = structure.size
  const raw = structure.raw
  const filled = new Uint8Array(sx * sy * sz)
  for (let i = 0; i < raw.length; i += 4) {
    const x = raw[i + 1], y = raw[i + 2], z = raw[i + 3]
    if (x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz) filled[(z * sy + y) * sx + x] = 1
  }
  const palette = structure.palette.slice()
  let voidState = palette.findIndex(e => STRUCT_VOID.test(e?.id ?? ""))
  if (voidState < 0) voidState = palette.push({ id: "minecraft:structure_void" }) - 1
  const rb = new RawBuilder((raw.length >> 2) + voids.length / 3)
  for (let i = 0, bi = 0; i < raw.length; i += 4, bi++) {
    rb.push(raw[i], raw[i + 1], raw[i + 2], raw[i + 3], structure.blockNbt.get(bi))
  }
  for (let i = 0; i < voids.length; i += 3) {
    const x = voids[i], y = voids[i + 1], z = voids[i + 2]
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) continue
    const k = (z * sy + y) * sx + x
    if (filled[k]) continue
    filled[k] = 1
    rb.push(voidState, x, y, z)
  }
  return derive(structure, rb.finish(), rb.nbt, { palette })
}

// walls went from boolean north/south/east/west to none/low/tall in 1.16
function fixLegacyProps(name, props) {
  if (!props) return props
  if (name.endsWith("_wall")) {
    const p = { ...props }
    for (const d of ["north", "south", "east", "west"]) {
      if (p[d] === "true") p[d] = "low"
      else if (p[d] === "false") p[d] = "none"
    }
    return p
  }
  return props
}

async function remapLoaderStates(structure, lib, assets) {
  const loaders = lib.ModelLoader?.list() ?? []
  if (!loaders.length) return
  const raw = structure.raw
  const byPos = new Map()
  for (let i = 0, bi = 0; i < raw.length; i += 4, bi++) byPos.set(raw[i + 1] + "," + raw[i + 2] + "," + raw[i + 3], bi)
  const matched = new Map()
  async function matchedModels(stateIdx) {
    if (matched.has(stateIdx)) return matched.get(stateIdx)
    let result = null
    const e = structure.palette[stateIdx]
    if (e?.id && !e.__fluidKey) {
      try {
        const models = await lib.parseBlockstate(assets, e.id, { properties: e.properties ?? {} })
        const datas = []
        for (const m of models) datas.push(await lib.resolveModelData(assets, m))
        if (datas.some(d => loaders.some(l => l.match?.(d)))) result = datas
      } catch {}
    }
    matched.set(stateIdx, result)
    return result
  }
  const byKey = new Map()
  structure.palette.forEach((e, i) => { if (e?.__loaderKey) byKey.set(e.__loaderKey, i) })
  for (let i = 0, bi = 0; i < raw.length; i += 4, bi++) {
    const state = raw[i]
    const datas = await matchedModels(state)
    if (!datas) continue
    const e = structure.palette[state]
    const bx = raw[i + 1], by = raw[i + 2], bz = raw[i + 3]
    const nbt = structure.blockNbt.get(bi) ?? null
    function neighborAt([dx, dy, dz]) {
      const nb = byPos.get((bx + dx) + "," + (by + dy) + "," + (bz + dz))
      const ne = nb !== undefined && structure.palette[raw[nb << 2]]
      return ne?.id ? { id: ne.id, ...(ne.properties ?? {}) } : null
    }
    const neighbors = q => Array.isArray(q[0]) ? q.map(neighborAt) : neighborAt(q)
    const block = { id: e.id, properties: e.properties ?? {}, pos: [bx, by, bz], neighbors, nbt }
    const variant = datas.map(d => lib.ModelLoader.variantKey(d, block) ?? "").join("/")
    const key = `${state}|${variant}|${JSON.stringify(nbt)}`
    let idx = byKey.get(key)
    if (idx === undefined) {
      idx = structure.palette.length
      const entry = { id: e.id }
      if (e.properties) entry.properties = e.properties
      entry.__block = block
      entry.__loaderKey = key
      structure.palette.push(entry)
      byKey.set(key, idx)
    }
    raw[i] = idx
  }
}

export const DEFAULT_DAYTIME = 1000

function settings() {
  return {
    lighting: "world",
    fullbright: false,
    daytime: DEFAULT_DAYTIME,
    dimension: "overworld",
    hideStructureBlocks: localStorage.getItem("hideStructureBlocks") !== "false",
    structureVoids: localStorage.getItem("structureVoids") === "true",
    technical: minimal ? true : localStorage.getItem("technicalBlocks") !== "false",
    manual: false
  }
}

function buildStatus() {
  return { hasStructureBlocks: false, building: false, status: "", progress: null, info: null, warn: null, landed: 0 }
}

const state = reactive(Object.assign(settings(), buildStatus()))

const WARN_MS = 10000
const PERF_KEY = "buildPerf2" // v2: rates are per non-air block

function loadPerf() {
  try {
    const p = JSON.parse(localStorage.getItem(PERF_KEY))
    return typeof p?.b === "number" && typeof p?.o === "number" ? p : null
  } catch { return null }
}

function savePerf(b, o) {
  const prev = loadPerf()
  const mix = (a, x) => a == null ? x : a * 0.5 + x * 0.5
  try { localStorage.setItem(PERF_KEY, JSON.stringify({ b: mix(prev?.b, b), o: mix(prev?.o, o) })) } catch {}
}

// ?force skips every size and duration warning dialog
let FORCE = false

let warnResolve = null
function askWarn(ms) {
  if (FORCE) return Promise.resolve(true)
  state.warn = { seconds: Math.max(Math.round(ms / 1000), 1) }
  return new Promise(r => { warnResolve = r })
}

const RESTORE_BLOCKS = 24000
let restoreGate = false, restoreGateAsked = false
function setRestoreGate(on) {
  restoreGate = on
  if (on) restoreGateAsked = false
}
async function restoreGateCheck(blocks, selection = false, approx = false) {
  if (!sessionActive()) return false
  if (FORCE || !restoreGate || restoreGateAsked || blocks <= RESTORE_BLOCKS) return true
  restoreGateAsked = true
  state.warn = { blocks, selection, approx }
  return new Promise(r => { warnResolve = r })
}

function answerWarn(ok) {
  state.warn = null
  warnResolve?.(ok)
  warnResolve = null
}

// seeded into template userData so the library shares one live uniform: daytime changes re-light with no rebuild
const daytimeUniform = { value: DEFAULT_DAYTIME }
const clocksSoon = debounce(updateClocks, 150)

let savedDaytime = DEFAULT_DAYTIME

const OPENABLE = /(^|:)([a-z_]+_)?(door|trapdoor|fence_gate)$/
const isDoorName = name => /(^|:)([a-z_]+_)?door$/.test(name) && !/trapdoor$/.test(name)
const isOpenable = e => !!(e?.properties && "open" in e.properties && OPENABLE.test(e.id || ""))
function sameProps(a, b) {
  const ka = Object.keys(a || {})
  if (ka.length !== Object.keys(b || {}).length) return false
  return ka.every(k => a[k] === b[k])
}

const current = shallowRef(null)
let source = null
let root = null
let sceneHandle = null
// compare mode keeps the outgoing build alive as the other half of the split
let stashed = null, stashNext = false
let inputIdxOf = null
let nonSolidPalette = new Set()
if (typeof window !== "undefined") window.__vroot = () => root
let animator = null
let templates = null
let nonSolid = new Set()
let sceneLight = null
let entityMarkers = []
let markerTextures = []
let pendingMarkers = []
let doorByCell = new Map()
let blockMap = null, blockMapFor = null

// the full build kept hidden during slice display, so slicers can swap back without a rebuild
let fullBundle = null
let rootSliced = false

function stateWithOpen(structure, stateIdx, open) {
  const e = structure.palette[stateIdx], props = { ...e.properties, open }
  let idx = structure.palette.findIndex(pe => pe.id === e.id && sameProps(pe.properties, props))
  if (idx < 0) {
    idx = structure.palette.length
    structure.palette.push({ id: e.id, properties: props })
  }
  return idx
}

function cellIndex() {
  const structure = current.value
  if (blockMapFor !== structure) {
    blockMap = new Map()
    const raw = structure.raw
    for (let i = 0, bi = 0; i < raw.length; i += 4, bi++) blockMap.set(raw[i + 1] + "," + raw[i + 2] + "," + raw[i + 3], bi)
    blockMapFor = structure
  }
  return blockMap
}

// geometry is centred on i*16: round, not floor, else every block straddles two cells
const cellOf = (wx, wy, wz) => [Math.round((wx - root.position.x) / 16), Math.round((wy - root.position.y) / 16), Math.round((wz - root.position.z) / 16)]

function blockAt(wx, wy, wz) {
  const structure = current.value
  if (!structure || !root) return null
  const [bx, by, bz] = cellOf(wx, wy, wz)
  const i = cellIndex().get(bx + "," + by + "," + bz)
  return i == null ? null : structure.palette[structure.raw[i << 2]]
}

// rotation-only state variants share one unrotated template, the rotation folded
// into each instance matrix; hidden instances collapse to zero scale
let doorSlots = new Map()
let stateRender = new Map()
let canonDoorTmpl = new Map()

const _dm = new THREE.Matrix4()
const _dzero = new THREE.Matrix4().makeScale(0, 0, 0)


function setDoorInstance(stateIdx, slot, pos, visible) {
  const r = stateRender.get(stateIdx)
  const s = r && doorSlots.get(r.key)
  if (!s) return
  for (const m of s.meshes) {
    const idx = m.ids ? m.ids[slot] : m.offset + slot
    if (visible) m.im.setMatrixAt(idx, _dm.makeTranslation(pos[0] * 16, pos[1] * 16, pos[2] * 16).multiply(r.rot).multiply(m.base))
    else m.im.setMatrixAt(idx, _dzero)
    if (m.im.instanceMatrix) m.im.instanceMatrix.needsUpdate = true
  }
}

// cube templates carry one geometry group per face even when every face shares
// a material, and three.js draws once per group; rebucketing the index by
// material turns 6 draws into 1 (invisible dummy faces drop out entirely)
function mergeInstanceSource(geometry, material) {
  const mats = [].concat(material)
  if (!geometry.index || !geometry.groups?.length || mats.length < 2) return { geometry, material }
  const keep = new Map()
  for (const g of geometry.groups) {
    const m = mats[g.materialIndex] ?? mats[0]
    if (!m || m.visible === false) continue
    let list = keep.get(m)
    if (!list) keep.set(m, list = [])
    list.push(g)
  }
  if (!keep.size) return null
  const src = geometry.index.array
  let total = 0
  for (const list of keep.values()) for (const g of list) total += Math.min(g.count, src.length - g.start)
  const index = new src.constructor(total)
  const geo = new THREE.BufferGeometry()
  for (const name in geometry.attributes) geo.setAttribute(name, geometry.attributes[name])
  let offset = 0
  const materials = []
  for (const [m, list] of keep) {
    const start = offset
    for (const g of list) {
      const count = Math.min(g.count, src.length - g.start)
      index.set(src.subarray(g.start, g.start + count), offset)
      offset += count
    }
    if (keep.size > 1) geo.addGroup(start, offset - start, materials.length)
    materials.push(m)
  }
  geo.setIndex(new THREE.BufferAttribute(index, 1))
  return { geometry: geo, material: materials.length > 1 ? materials : materials[0] }
}

function collapseGroupDraws(obj) {
  obj.traverse(o => {
    if (!o.isMesh || o.isInstancedMesh) return
    const merged = mergeInstanceSource(o.geometry, o.material)
    if (merged) {
      o.geometry = merged.geometry
      o.material = merged.material
    }
  })
  return obj
}

const doorGeoHashes = new WeakMap()
function doorGeoHash(geo) {
  let h = doorGeoHashes.get(geo)
  if (h !== undefined) return h
  h = 0x811c9dc5
  for (const name of ["position", "normal", "uv"]) {
    const arr = geo.attributes[name]?.array
    if (!arr) continue
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
    for (let i = 0; i < bytes.length; i++) h = (h ^ bytes[i]) * 0x01000193 >>> 0
  }
  const idx = geo.index?.array
  if (idx) for (let i = 0; i < idx.length; i++) h = (h ^ idx[i]) * 0x01000193 >>> 0
  doorGeoHashes.set(geo, h)
  return h
}

function attachDoors(entries) {
  const structure = current.value
  doorByCell = new Map()
  doorSlots = new Map()
  if (!entries.length) return
  function slotFor(stateIdx) {
    const key = stateRender.get(stateIdx).key
    let s = doorSlots.get(key)
    if (!s) doorSlots.set(key, s = { count: 0, meshes: [] })
    return s.count++
  }
  for (const e of entries) {
    e.openSlot = slotFor(e.openIdx)
    e.closedSlot = slotFor(e.closedIdx)
  }

  // wood variants share model geometry and differ only by texture, so their
  // textures pack into one atlas addressed by a per-instance uv rect, and
  // every state with the same shape lands in one instanced draw
  const atlasable = new Map(), legacy = new Map()
  for (const [key, s] of doorSlots) {
    const tmpl = canonDoorTmpl.get(key)
    if (!tmpl) continue
    tmpl.updateMatrixWorld(true)
    const list = []
    let ok = true
    tmpl.traverse(o => {
      if (!o.isMesh) return
      const mats = [].concat(o.material)
      const textured = mats.filter(m => m.uniforms?.map?.value)
      const tex = textured[0]?.uniforms.map.value
      if (!tex?.image?.width || !textured.every(m => m.uniforms.map.value === tex)) ok = false
      list.push({ geometry: o.geometry, material: o.material, mats, tex, base: o.matrixWorld.clone() })
    })
    ;(ok && list.length ? atlasable : legacy).set(key, list)
  }

  for (const [key, list] of legacy) {
    const s = doorSlots.get(key)
    for (const m of list) {
      const merged = mergeInstanceSource(m.geometry, m.material)
      if (!merged) continue
      const im = new THREE.InstancedMesh(merged.geometry, merged.material, s.count)
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      // geometry bounds would frustum-cull the spread instances wrongly
      im.frustumCulled = false
      for (let i = 0; i < s.count; i++) im.setMatrixAt(i, _dzero)
      root.add(im)
      s.meshes.push({ im, base: m.base, offset: 0 })
    }
  }

  if (atlasable.size) {
    const texList = [], texIndex = new Map()
    for (const list of atlasable.values()) for (const m of list) {
      if (!texIndex.has(m.tex)) { texIndex.set(m.tex, texList.length); texList.push(m.tex) }
    }
    const cols = Math.ceil(Math.sqrt(texList.length))
    const tileW = Math.max(...texList.map(t => t.image.width))
    const tileH = Math.max(...texList.map(t => t.image.height))
    const atlas = document.createElement("canvas")
    atlas.width = cols * tileW
    atlas.height = Math.ceil(texList.length / cols) * tileH
    const ctx = atlas.getContext("2d")
    const rects = texList.map((t, i) => {
      const x = (i % cols) * tileW, y = ((i / cols) | 0) * tileH
      ctx.drawImage(t.image, x, y)
      return [x / atlas.width, 1 - (y + t.image.height) / atlas.height, t.image.width / atlas.width, t.image.height / atlas.height]
    })
    const atlasTex = new THREE.CanvasTexture(atlas)
    atlasTex.colorSpace = THREE.NoColorSpace
    atlasTex.magFilter = atlasTex.minFilter = THREE.NearestFilter
    atlasTex.generateMipmaps = false
    markerTextures.push(atlasTex)
    // every atlasable door goes into one BatchedMesh: per-slot geometry copies
    // with the atlas rect baked into the uvs, so no per-instance attribute or
    // shader patch is needed and all doors render as a single draw
    const variantCache = new Map()
    const parts = [], mixed = []
    let instances = 0, vertCount = 0, indexCount = 0
    for (const [key, list] of atlasable) {
      const s = doorSlots.get(key)
      for (const m of list) {
        const merged = mergeInstanceSource(m.geometry, m.material)
        if (!merged) continue
        if (Array.isArray(merged.material)) { mixed.push({ s, base: m.base, merged }); continue }
        const rect = rects[texIndex.get(m.tex)]
        const vk = doorGeoHash(merged.geometry) + "|" + rect.join(",")
        let geo = variantCache.get(vk)
        if (!geo) {
          geo = new THREE.BufferGeometry()
          for (const [name, attr] of Object.entries(merged.geometry.attributes)) geo.setAttribute(name, attr)
          if (merged.geometry.index) geo.setIndex(merged.geometry.index)
          const src = merged.geometry.attributes.uv
          const uv = new Float32Array(src.count * 2)
          for (let i = 0; i < src.count; i++) {
            uv[i * 2] = src.getX(i) * rect[2] + rect[0]
            uv[i * 2 + 1] = src.getY(i) * rect[3] + rect[1]
          }
          geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2))
          variantCache.set(vk, geo)
        }
        parts.push({ s, base: m.base, geometry: geo, count: s.count, srcMat: merged.material })
        instances += s.count
        vertCount += geo.attributes.position.count * s.count
        indexCount += (geo.index ? geo.index.count : geo.attributes.position.count) * s.count
      }
    }
    if (parts.length) {
      const src = parts[0].srcMat
      const material = src.clone()
      // three's clone deep-copies uniform textures (a duplicate light volume
      // uploaded per build); share the source entries and swap only the map
      if (material.uniforms) material.uniforms = { ...src.uniforms, map: { value: atlasTex } }
      else material.map = atlasTex
      const bm = new THREE.BatchedMesh(instances, vertCount, indexCount, material)
      bm.frustumCulled = false
      bm.perObjectFrustumCulled = false
      bm.sortObjects = false
      const batchSlots = []
      for (const p of parts) {
        const ids = []
        for (let i = 0; i < p.count; i++) {
          const id = bm.addGeometry(p.geometry)
          ids.push(id)
          bm.setMatrixAt(id, _dzero)
          batchSlots.push({ id, geometry: p.geometry })
        }
        p.s.meshes.push({ im: bm, ids, base: p.base })
      }
      bm.userData.batchSlots = batchSlots
      root.add(bm)
    }
    for (const f of mixed) {
      const im = new THREE.InstancedMesh(f.merged.geometry, f.merged.material, f.s.count)
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      im.frustumCulled = false
      for (let i = 0; i < f.s.count; i++) im.setMatrixAt(i, _dzero)
      root.add(im)
      f.s.meshes.push({ im, base: f.base, offset: 0 })
    }
  }
  for (const e of entries) {
    const open = structure.palette[e.b.state].properties.open === "true"
    setDoorInstance(e.openIdx, e.openSlot, e.b.pos, open)
    setDoorInstance(e.closedIdx, e.closedSlot, e.b.pos, !open)
    doorByCell.set(e.b.pos.join(","), { b: e.b, bi: e.bi, openIdx: e.openIdx, closedIdx: e.closedIdx, openSlot: e.openSlot, closedSlot: e.closedSlot, pair: null })
  }
  for (const reg of doorByCell.values()) {
    if (!isDoorName(structure.palette[reg.b.state].id)) continue
    const [x, y, z] = reg.b.pos
    reg.pair = doorByCell.get(x + "," + (y + 1) + "," + z) || doorByCell.get(x + "," + (y - 1) + "," + z) || null
  }
}

// yaw snaps to the nearest cardinal like the game's Direction.fromYRot
const ENTITY_BOX = 14

// egg-less mobs borrow a lookalike's egg
const EGG_ALIASES = { giant: "zombie", evoker_fangs: "evoker", llama_spit: "llama", wither_skull: "wither", shulker_bullet: "shulker" }

const STAND_INS = { item: "stick" }

async function entityMarkerCanvas(lib, assets, name, item) {
  const c = document.createElement("canvas")
  c.width = 64
  c.height = 64
  let drawn = false
  if (item?.id) {
    try {
      await lib.renderItem({ id: item.id, components: item.components ?? {}, assets, width: 64, height: 64, canvas: c })
      drawn = true
    } catch {}
  }
  if (!drawn && name === "mannequin") {
    try {
      const buf = await lib.readFile(assets, "assets/minecraft/textures/entity/player/wide/steve.png")
      if (buf) {
        const bmp = await createImageBitmap(new Blob([buf]))
        const ctx = c.getContext("2d")
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(bmp, 8, 8, 8, 8, 0, 0, 64, 64)
        ctx.drawImage(bmp, 40, 8, 8, 8, 0, 0, 64, 64)
        drawn = true
      }
    } catch {}
  }
  const fallbacks = STAND_INS[name] ? [STAND_INS[name]] : [name + "_spawn_egg", (EGG_ALIASES[name] ?? name) + "_spawn_egg", name]
  if (!drawn) for (const item of fallbacks) {
    try {
      if (!await lib.readFile(assets, `assets/minecraft/items/${item}.json`)) continue
      await lib.renderItem({ id: item, assets, width: 64, height: 64, canvas: c })
      drawn = true
      break
    } catch {}
  }
  if (!drawn) for (const item of fallbacks) {
    const m = item.match(/^(.+)_spawn_egg$/)
    if (!m) continue
    try {
      const egg = renderSpawnEgg(lib, assets, m[1], { width: 64, height: 64, canvas: c })
      if (!egg) continue
      await egg
      drawn = true
      break
    } catch {}
  }
  if (!drawn) {
    try {
      const font = await getFont()
      const ctx = c.getContext("2d")
      const s = 6
      const x = Math.round((64 - measure(font, "?") * s) / 2)
      const y = Math.round((64 - font.ch * s) / 2)
      drawText(ctx, font, "?", x + s, y + s, { scale: s, color: "#3f3f3f" })
      drawText(ctx, font, "?", x, y, { scale: s, color: "#ffffff" })
    } catch { return null }
  }
  return c
}

async function attachEntityTag(nbt, wx, topY, wz) {
  const label = plainText(nbt?.CustomName ?? "")
  if (!label) return
  try {
    const font = await getFont()
    const S = 4, pad = S * 2
    const c = document.createElement("canvas")
    c.width = Math.ceil(measure(font, label) * S) + pad * 2
    c.height = font.ch * S + pad * 2
    const ctx = c.getContext("2d")
    ctx.fillStyle = "#00000059"
    ctx.fillRect(0, 0, c.width, c.height)
    drawText(ctx, font, label, pad, pad, { scale: S })
    const H = 5, w = H * c.width / c.height
    pendingMarkers.push({ canvas: c, x: wx, y: topY + 3 + H / 2, z: wz, w, h: H, blend: true })
  } catch {}
}

const FRAME = /(^|:)(glow_)?item_frame$/
const CUSHION = /^(minecraft:)?cushion$/
const CUSHION_UVS = { north: [4, 4, 8, 5], east: [0, 4, 4, 5], south: [12, 4, 16, 5], west: [8, 4, 12, 5], up: [8, 4, 4, 0], down: [12, 0, 8, 4] }
const CUSHION_Y = { north: 0, east: 90, south: 180, west: 270 }

function cushionModel(color, facing) {
  const faces = Object.fromEntries(Object.entries(CUSHION_UVS).map(([face, uv]) => [face, { uv, texture: "#cushion" }]))
  return {
    model: {
      ignore_atlas_restrictions: true,
      texture_size: [64, 64],
      textures: { cushion: `entity/cushion/${typeof color === "string" ? color : "white"}_cushion` },
      elements: [{ from: [0.005, 0.005, 0.005], to: [15.995, 3.995, 15.995], faces }]
    },
    y: CUSHION_Y[facing] ?? 0
  }
}

function yawFacing(yaw) {
  return ["south", "west", "north", "east"][((Math.floor(yaw / 90 + 0.5) % 4) + 4) % 4]
}

export function cushionOf(entity) {
  return CUSHION.test(entity.nbt?.id ?? "") ? cushionModel(entity.nbt.color, yawFacing(Number(entity.nbt.Rotation?.[0] ?? 0))) : null
}
const FACING6 = ["down", "up", "north", "south", "west", "east"]
const FRAME_ROT = { south: [0, Math.PI], west: [0, Math.PI / 2], east: [0, -Math.PI / 2], up: [-Math.PI / 2, Math.PI], down: [Math.PI / 2, Math.PI] }
const LIVE_ITEM = /(^|:)(compass|clock)$/


function mapIdOf(it) {
  const n = Number(it?.components?.["minecraft:map_id"] ?? it?.tag?.map)
  return Number.isFinite(n) ? n : null
}

const COMPASS_2D = { south: 0, west: 1, north: 2, east: 3 }
function compassValue(facing, rot) {
  const corr = facing === "up" ? 90 : facing === "down" ? -90 : 0
  const yDeg = 180 + (COMPASS_2D[facing] ?? -1) * 90 + rot * 45 + corr
  return ((0.5 - yDeg / 360) % 1 + 1) % 1
}

function clockValue(daytime) {
  const u = (((daytime - 6000) / 24000) % 1 + 1) % 1
  let lo = 0, hi = 1
  for (let i = 0; i < 24; i++) {
    const s = (lo + hi) / 2
    const x = 3 * s * (1 - s) * (1 - s) * 0.362 + 3 * s * s * (1 - s) * 0.638 + s * s * s
    if (x < u) lo = s; else hi = s
  }
  const s = (lo + hi) / 2
  return 3 * s * (1 - s) * (1 - s) * 0.241 + 3 * s * s * (1 - s) * 0.759 + s * s * s
}

let clockFrames = []
let frameCtx = null
let buildDim = "overworld"
const lightingOpt = light => state.lighting === "world" ? { dimension: buildDim, light, daytime: state.daytime } : state.lighting
async function updateClocks() {
  if (!frameCtx || !clockFrames.length) return
  const { lib, assets } = frameCtx
  const v = clockValue(state.daytime)
  for (const cf of clockFrames) {
    if (!cf.holder) continue
    const disp = cf.disp ?? { type: "fallback", display: "fixed" }
    try {
      const tmp = new THREE.Group()
      tmp.userData.daytime = daytimeUniform
      for (const m of await lib.parseItemDefinition(assets, cf.item, { components: { ...cf.components, "minecraft:time": v }, display: disp })) {
        const resolved = await lib.resolveModelData(assets, m)
        await lib.loadModel(assets, resolved, { parent: tmp, display: disp, lighting: lightingOpt(sceneLight), animate: false, ...(cf.glow ? { emission: 15 } : null) })
      }
      collapseGroupDraws(tmp)
      cf.holder.clear()
      for (const c of Array.from(tmp.children)) cf.holder.add(c)
    } catch {}
  }
}

const MAP_SAMPLE = {
  north: (bx, by, bz, cx, cy) => [bx * 128 + 127 - cx, by * 128 + 127 - cy],
  south: (bx, by, bz, cx, cy) => [bx * 128 + cx, by * 128 + 127 - cy],
  east: (bx, by, bz, cx, cy) => [bz * 128 + 127 - cx, by * 128 + 127 - cy],
  west: (bx, by, bz, cx, cy) => [bz * 128 + cx, by * 128 + 127 - cy],
  up: (bx, by, bz, cx, cy) => [bx * 128 + cx, bz * 128 + cy],
  down: (bx, by, bz, cx, cy) => [bx * 128 + cx, bz * 128 + 127 - cy]
}

let mapArtCache = new Map()

async function mapArtFor(bx, by, bz, facing, id) {
  const key = (id == null ? "p:" + bx + "," + by + "," + bz : id) + "|" + facing
  let canvas = mapArtCache.get(key)
  if (canvas) return canvas
  if (draining) return null
  canvas = document.createElement("canvas")
  canvas.width = canvas.height = 128
  await drawFakeMap(canvas, (cx, cy) => MAP_SAMPLE[facing](bx, by, bz, cx, cy), id)
  mapArtCache.set(key, canvas)
  return canvas
}

async function precomputeMapArt(structure, lib, assets) {
  mapArtCache = new Map()
  randomiseFakeMapWorld()
  frameCtx = { lib, assets }
  const jobs = []
  const mb = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  for (const e of structure.entities ?? []) {
    if (typeof e.nbt?.id !== "string" || !FRAME.test(e.nbt.id)) continue
    if (!/(^|:)filled_map$/.test(e.nbt.Item?.id ?? "")) continue
    const facing = FACING6[Number(e.nbt.Facing ?? 3)] ?? "south"
    const sample = MAP_SAMPLE[facing]
    if (!sample) continue
    const id = mapIdOf(e.nbt.Item)
    if (id != null && useWorld().hasMap(id)) continue
    const bx = Math.floor(e.pos[0]), by = Math.floor(e.pos[1]), bz = Math.floor(e.pos[2])
    jobs.push({ bx, by, bz, facing, id })
    for (const [cx, cy] of [[0, 0], [127, 127]]) {
      const [u, v] = sample(bx, by, bz, cx, cy)
      mb.x0 = Math.min(mb.x0, u); mb.x1 = Math.max(mb.x1, u)
      mb.y0 = Math.min(mb.y0, v); mb.y1 = Math.max(mb.y1, v)
    }
  }
  if (!jobs.length || draining) return
  if (!useWorld().state.active && mb.x1 - mb.x0 <= 4096 && mb.y1 - mb.y0 <= 4096) prepareFakeMapArea(mb.x0, mb.y0, mb.x1, mb.y1)
  let done = 0
  for (const j of jobs) {
    if (draining) return
    await mapArtFor(j.bx, j.by, j.bz, j.facing, j.id)
    done++
    if (jobs.length > 1) {
      state.status = `generating maps… ${Math.round(done / jobs.length * 100)}%`
      state.progress = { phase: "maps", done, total: jobs.length }
    }
    if (done % 4 === 0) await yieldTask()
  }
  state.progress = null
}

async function attachEntities(structure, lib, assets) {
  const groupCache = new Map()
  const texCache = new Map()
  const sprites = []
  entityMarkers = []
  pendingMarkers = []
  clockFrames = []
  for (const e of structure.entities ?? []) {
    const id = e.nbt?.id
    if (typeof id !== "string") continue
    const [ns, name] = id.includes(":") ? id.split(":") : ["minecraft", id]
    const frame = FRAME.test(id)
    const glow = frame && id.includes("glow")
    let facing = yawFacing(Number(e.nbt.Rotation?.[0] ?? 0))
    if (frame) facing = FACING6[Number(e.nbt.Facing ?? 3)] ?? facing
    const data = { facing }
    for (const [k, v] of Object.entries(e.nbt)) if (typeof v === "string" && k !== "id") data[k] = v
    const frameItem = frame ? e.nbt.Item?.id : null
    const frameMap = typeof frameItem === "string" && /(^|:)filled_map$/.test(frameItem)
    if (frameMap) data.map = "true"
    const invisible = frame && Number(e.nbt.Invisible ?? 0) === 1
    const key = id + "|" + JSON.stringify(data) + (frame ? `|${frameItem ?? ""}|${e.nbt.ItemRotation ?? 0}|${invisible ? 1 : 0}` : "")
    let template = groupCache.get(key)
    if (template === undefined) {
      template = null
      try {
        const cushion = CUSHION.test(id)
        const blockId = !cushion && await lib.readFile(assets, `assets/${ns}/blockstates/${name}.json`) ? id : null
        if (blockId || cushion) {
          const g = new THREE.Group()
          g.userData.daytime = daytimeUniform
          if (!frame) {
            for (const model of cushion ? [cushionModel(data.color, facing)] : await lib.parseBlockstate(assets, blockId, { properties: data })) {
              const data = await lib.resolveModelData(assets, model)
              await lib.loadModel(assets, data, { parent: g, display: {}, lighting: lightingOpt(sceneLight), animate: false })
            }
          }
          if (frame && typeof frameItem === "string" && !frameMap && LIVE_ITEM.test(frameItem)) {
            try {
              const disp = { type: "fallback", display: "fixed" }
              const itemGroup = new THREE.Group()
              itemGroup.userData.daytime = daytimeUniform
              const itemData = { ...(e.nbt.Item.components ?? {}) }
              if (/(^|:)compass$/.test(frameItem)) itemData["minecraft:compass"] = compassValue(facing, Number(e.nbt.ItemRotation ?? 0))
              if (/(^|:)clock$/.test(frameItem)) itemData["minecraft:time"] = clockValue(state.daytime)
              for (const m of await lib.parseItemDefinition(assets, frameItem, { components: itemData, display: disp })) {
                const resolved = await lib.resolveModelData(assets, m)
                await lib.loadModel(assets, resolved, { parent: itemGroup, display: disp, lighting: lightingOpt(sceneLight), animate: false, ...(glow ? { emission: 15 } : null) })
              }
              if (itemGroup.children.length) {
                itemGroup.name = "frameItem"
                itemGroup.position.z = invisible ? 8 : 7
                itemGroup.scale.setScalar(0.5)
                itemGroup.rotation.z = Number(e.nbt.ItemRotation ?? 0) * Math.PI / 4
                g.add(itemGroup)
              }
            } catch {}
          }
          if (frame && FRAME_ROT[facing]) g.rotation.set(FRAME_ROT[facing][0], FRAME_ROT[facing][1], 0)
          if (g.children.length || frame) template = collapseGroupDraws(g)
        }
      } catch {}
      groupCache.set(key, template)
    }
    const wx = frame ? Math.floor(e.pos[0]) * 16 : e.pos[0] * 16 - 8
    const wy = frame ? Math.floor(e.pos[1]) * 16 : e.pos[1] * 16
    const wz = frame ? Math.floor(e.pos[2]) * 16 : e.pos[2] * 16 - 8
    if (template) {
      const g = groupCache.get(key).clone()
      g.position.set(wx, wy, wz)
      let box
      if (frame) {
        const half = frameMap ? 8 : 6
        box = new THREE.Box3(new THREE.Vector3(-half, -half, invisible ? 7.8 : 7), new THREE.Vector3(half, half, 8))
        g.updateMatrix()
        box.applyMatrix4(g.matrix)
      } else {
        box = new THREE.Box3().setFromObject(g)
      }
      root.add(g)

      if (frame && typeof frameItem === "string" && /(^|:)clock$/.test(frameItem)) {
        clockFrames.push({ holder: g.getObjectByName("frameItem"), item: frameItem, components: e.nbt.Item.components ?? {}, glow })
      }
      const noBox = box.isEmpty()
      entityMarkers.push(noBox
        ? { stack: [e], x: wx, y: wy - 8, z: wz }
        : { stack: [e], x: wx, y: box.min.y, z: wz, h: box.max.y - box.min.y, box })
      await attachEntityTag(e.nbt, wx, noBox ? wy + 8 : box.max.y, wz)
      continue
    }
    const item = name === "item" ? e.nbt.Item : null
    sprites.push({ e, name, item, key: item?.id ? `${item.id}|${JSON.stringify(item.components ?? {})}` : name, wx, wy, wz })
  }

  const clusters = []
  const touches = (a, b) => Math.abs(a.wx - b.wx) < ENTITY_BOX && Math.abs(a.wy - b.wy) < ENTITY_BOX && Math.abs(a.wz - b.wz) < ENTITY_BOX
  for (const s of sprites) {
    const hits = clusters.filter(c => c.some(o => touches(o, s)))
    if (!hits.length) {
      clusters.push([s])
      continue
    }
    hits[0].push(s)
    for (const other of hits.slice(1)) {
      hits[0].push(...other)
      clusters.splice(clusters.indexOf(other), 1)
    }
  }
  for (const c of clusters) {
    for (const s of c) if (!texCache.has(s.key)) texCache.set(s.key, await entityMarkerCanvas(lib, assets, s.name, s.item))
    const cx = c.reduce((a, s) => a + s.wx, 0) / c.length
    const cy = c.reduce((a, s) => a + s.wy, 0) / c.length
    const cz = c.reduce((a, s) => a + s.wz, 0) / c.length
    let canvas = texCache.get(c[0].key)
    let px = 64
    if (canvas && c.length > 1) {
      const off = 4 // one icon pixel at the 64px render scale
      px = 64 + (c.length - 1) * off
      canvas = document.createElement("canvas")
      canvas.width = canvas.height = px
      const ctx = canvas.getContext("2d")
      ctx.imageSmoothingEnabled = false
      for (let i = c.length - 1; i >= 0; i--) {
        const t = texCache.get(c[i].key)
        if (t) ctx.drawImage(t, (c.length - 1 - i) * off, (c.length - 1 - i) * off, 64, 64)
      }
    }
    let blend = false
    if (!canvas) {
      canvas = document.createElement("canvas")
      canvas.width = canvas.height = 64
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "rgba(255, 255, 255, 0.4)"
      ctx.fillRect(0, 0, 64, 64)
      blend = true
    }
    const scale = 10 * px / 64
    pendingMarkers.push({ canvas, x: cx, y: cy - 8 + ENTITY_BOX / 2, z: cz, w: scale, h: scale, blend })
    entityMarkers.push({ stack: c.map(s => s.e), x: cx, y: cy - 8, z: cz })
    for (const s of c) await attachEntityTag(s.e.nbt, s.wx, s.wy - 8 + ENTITY_BOX, s.wz)
  }
}

async function attachSpawnerEggs(structure, lib, assets) {
  const texCache = new Map()
  const raw = structure.raw
  for (const [bi, nbt] of structure.blockNbt) {
    if (!/(^|[:_])spawner$/.test(structure.palette[raw[bi << 2]]?.id ?? "")) continue
    let id = nbt?.SpawnData?.entity?.id ?? nbt?.SpawnPotentials?.[0]?.data?.entity?.id
    if (!id) {
      const cfg = await readTrialSpawnerConfig(nbt?.normal_config)
      id = cfg?.spawn_potentials?.[0]?.data?.entity?.id
    }
    if (typeof id !== "string") continue
    const name = id.includes(":") ? id.split(":")[1] : id
    if (!texCache.has(name)) texCache.set(name, await entityMarkerCanvas(lib, assets, name))
    const canvas = texCache.get(name)
    if (!canvas) continue
    const j = bi << 2
    pendingMarkers.push({ canvas, x: raw[j + 1] * 16, y: raw[j + 2] * 16, z: raw[j + 3] * 16, w: 9, h: 9, blend: false })
  }
}

// all markers share one atlas and one camera-facing instanced quad per blend
// mode; icons alpha-test so their empty pixels keep depth-writing correctly,
// name tags blend for the translucent backing
function attachMarkerSprites() {
  const _mm = new THREE.Matrix4()
  for (const blend of [false, true]) {
    const list = pendingMarkers.filter(m => m.blend === blend)
    if (!list.length) continue
    const area = list.reduce((a, m) => a + m.canvas.width * m.canvas.height, 0)
    const maxW = Math.max(Math.ceil(Math.sqrt(area)), ...list.map(m => m.canvas.width))
    let px = 0, py = 0, rowH = 0, aw = 0
    for (const m of Array.from(list).sort((a, b) => b.canvas.height - a.canvas.height)) {
      if (px + m.canvas.width > maxW) { px = 0; py += rowH; rowH = 0 }
      m.tx = px
      m.ty = py
      px += m.canvas.width
      rowH = Math.max(rowH, m.canvas.height)
      aw = Math.max(aw, px)
    }
    const atlas = document.createElement("canvas")
    atlas.width = aw
    atlas.height = py + rowH
    const ctx = atlas.getContext("2d")
    const tex = new THREE.CanvasTexture(atlas)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.magFilter = THREE.NearestFilter
    markerTextures.push(tex)
    const geo = new THREE.PlaneGeometry(1, 1)
    const uvRect = new Float32Array(list.length * 4)
    const mat = new THREE.ShaderMaterial({
      uniforms: { map: { value: tex } },
      vertexShader: `
        attribute vec4 uvRect;
        varying vec2 vUv;
        void main() {
          vUv = uvRect.xy + uv * uvRect.zw;
          vec4 mv = modelViewMatrix * vec4(instanceMatrix[3].xyz, 1.0);
          mv.xy += position.xy * vec2(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz));
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        uniform sampler2D map;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(map, vUv);
          ${blend ? "" : "if (c.a < 0.5) discard;"}
          gl_FragColor = c;
          #include <colorspace_fragment>
        }
      `,
      transparent: blend
    })
    const im = new THREE.InstancedMesh(geo, mat, list.length)
    im.frustumCulled = false
    list.forEach((m, i) => {
      ctx.drawImage(m.canvas, m.tx, m.ty)
      uvRect.set([m.tx / atlas.width, 1 - (m.ty + m.canvas.height) / atlas.height, m.canvas.width / atlas.width, m.canvas.height / atlas.height], i * 4)
      im.setMatrixAt(i, _mm.makeScale(m.w, m.h, 1).setPosition(m.x, m.y, m.z))
    })
    geo.setAttribute("uvRect", new THREE.InstancedBufferAttribute(uvRect, 4))
    root.add(im)
  }
  pendingMarkers = []
}

const SHELF_DISPLAY = { type: "fallback", display: "on_shelf" }
const SHELF_YAW = { south: 0, west: -Math.PI / 2, north: Math.PI, east: Math.PI / 2 }

async function attachShelves(structure, lib, assets) {
  const cache = new Map()
  const raw = structure.raw
  for (const [bi, nbt] of structure.blockNbt) {
    const entry = structure.palette[raw[bi << 2]]
    if (!/(^|_)shelf$/.test((entry?.id ?? "").replace(/^minecraft:/, ""))) continue
    const items = nbt?.Items
    if (!Array.isArray(items) || !items.length) continue
    const alignBottom = Number(nbt.align_items_to_bottom ?? 0) === 1
    const facing = entry.properties?.facing ?? "north"
    const g = new THREE.Group()
    for (const it of items) {
      if (typeof it?.id !== "string" || !LIVE_ITEM.test(it.id)) continue
      const compass = /(^|:)compass$/.test(it.id)
      const clock = /(^|:)clock$/.test(it.id)
      const key = it.id + "|" + JSON.stringify(it.components ?? null) + (compass ? "|" + facing : "")
      let template = cache.get(key)
      if (template === undefined) {
        template = null
        try {
          const inner = new THREE.Group()
          inner.userData.daytime = daytimeUniform
          const itemData = { ...(it.components ?? {}) }
          if (compass) itemData["minecraft:compass"] = compassValue(facing, 0)
          if (clock) itemData["minecraft:time"] = clockValue(state.daytime)
          for (const m of await lib.parseItemDefinition(assets, it.id, { components: itemData, display: SHELF_DISPLAY })) {
            const resolved = await lib.resolveModelData(assets, m)
            await lib.loadModel(assets, resolved, { parent: inner, display: SHELF_DISPLAY, lighting: lightingOpt(sceneLight), animate: false })
          }
          if (inner.children.length) template = { inner: collapseGroupDraws(inner), box: new THREE.Box3().setFromObject(inner) }
        } catch {}
        cache.set(key, template)
      }
      if (!template) continue
      const slot = Math.min(2, Math.max(0, Number(it.Slot ?? 0)))
      const inner = template.inner.clone()
      inner.position.y = -template.box.min.y - (alignBottom ? 0 : (template.box.max.y - template.box.min.y) / 2)
      const holder = new THREE.Group()
      holder.add(inner)
      holder.position.set((slot - 1) * 5, alignBottom ? -4 : 0, -4)
      holder.scale.setScalar(0.25)
      g.add(holder)
      if (clock) clockFrames.push({ holder: inner, item: it.id, components: it.components ?? {}, disp: SHELF_DISPLAY })
    }
    if (!g.children.length) continue
    g.userData.daytime = daytimeUniform
    g.rotation.y = SHELF_YAW[entry.properties?.facing] ?? Math.PI
    const j = bi << 2
    g.position.set(raw[j + 1] * 16, raw[j + 2] * 16, raw[j + 3] * 16)
    root.add(g)
  }
}

function boxForEntity(m) {
  if (m.box) return _aimBox.copy(m.box).translate(root.position)
  _aimBox.min.set(m.x - ENTITY_BOX / 2, m.y, m.z - ENTITY_BOX / 2)
  _aimBox.max.set(m.x + ENTITY_BOX / 2, m.y + (m.h ?? ENTITY_BOX), m.z + ENTITY_BOX / 2)
  _aimBox.translate(root.position)
  return _aimBox
}

// entities can share a marker (overlapping ones cluster into one), so the box
// for a structure entity comes from whichever marker carries it
function boxForEntityData(e) {
  const id = e.nbt?.id
  const same = x => x === e || (x.nbt?.id === id && x.pos?.every((v, i) => v === e.pos[i]))
  const m = entityMarkers.find(m => m.stack?.some(same))
  return m ? boxForEntity(m) : null
}

const _markerV = new THREE.Vector3()
function markerUnderRay(ray, maxDist) {
  let best = null, bestD = maxDist
  for (const m of entityMarkers) {
    const p = ray.intersectBox(boxForEntity(m), _markerV)
    if (!p) continue
    const d = p.distanceTo(ray.origin)
    if (d < bestD) {
      bestD = d
      best = m
    }
  }
  return best
}

function toggleDoor(reg) {
  const structure = current.value
  const open = structure.palette[reg.b.state].properties.open !== "true"
  const regs = reg.pair ? [reg, reg.pair] : [reg]
  for (const r of regs) {
    r.b.state = open ? r.openIdx : r.closedIdx
    structure.raw[r.bi << 2] = r.b.state
    setDoorInstance(r.openIdx, r.openSlot, r.b.pos, open)
    setDoorInstance(r.closedIdx, r.closedSlot, r.b.pos, !open)
  }
  return regs.map(r => r.b)
}

function rayBoxT(ox, oy, oz, dx, dy, dz, x0, y0, z0, x1, y1, z1) {
  let tmin = 0, tmax = Infinity
  for (const [o, d, a, b] of [[ox, dx, x0, x1], [oy, dy, y0, y1], [oz, dz, z0, z1]]) {
    if (Math.abs(d) < 1e-9) {
      if (o < a || o > b) return null
    } else {
      let t1 = (a - o) / d, t2 = (b - o) / d
      if (t1 > t2) [t1, t2] = [t2, t1]
      tmin = Math.max(tmin, t1)
      tmax = Math.min(tmax, t2)
      if (tmin > tmax) return null
    }
  }
  return tmin
}

// block-centred local coords; merged meshes carry per-element boxes in
// userData.collision, so a stair keeps its stepped boxes
let collBoxCache = new Map()
let aimBoxCache = new Map()
const _cb = new THREE.Box3()
function templateBoxes(tmpl, arr, skipFluid = false) {
  const skip = o => {
    for (let p = o; p && p !== tmpl; p = p.parent) {
      if (p.userData?.dynamic === "enchanting_book") return true
      if (skipFluid && p.userData?.model?.fluid) return true
    }
    return false
  }
  tmpl.updateMatrixWorld(true)
  tmpl.traverse(o => {
    const coll = o.userData.collision
    if (coll) {
      if (skip(o)) return
      for (const c of coll) {
        _cb.min.set(c[0], c[1], c[2])
        _cb.max.set(c[3], c[4], c[5])
        _cb.applyMatrix4(o.matrixWorld)
        if (!_cb.isEmpty()) arr.push([_cb.min.x, _cb.min.y, _cb.min.z, _cb.max.x, _cb.max.y, _cb.max.z])
      }
      return
    }
    if (!o.isMesh || o.parent?.userData.collision) return
    if (skip(o)) return
    _cb.setFromObject(o)
    if (!_cb.isEmpty()) arr.push([_cb.min.x, _cb.min.y, _cb.min.z, _cb.max.x, _cb.max.y, _cb.max.z])
  })
  return arr
}
function shiftBoxes(arr, off) {
  if (!off) return arr
  for (const b of arr) {
    b[0] += off[0] * 16
    b[3] += off[0] * 16
    b[1] += off[1] * 16
    b[4] += off[1] * 16
    b[2] += off[2] * 16
    b[5] += off[2] * 16
  }
  return arr
}
function templateFor(i, stateIdx) {
  if (sceneHandle && inputIdxOf) {
    const ii = i != null ? inputIdxOf[i] : -1
    if (ii >= 0) {
      const ti = sceneHandle.blockTemplate[ii]
      if (ti !== 0xFFFFFFFF) {
        const t = sceneHandle.templates[ti]
        const bo = sceneHandle.blockOffset
        const off = bo && (bo[ii * 3] || bo[ii * 3 + 1] || bo[ii * 3 + 2]) ? [bo[ii * 3], bo[ii * 3 + 1], bo[ii * 3 + 2]] : null
        return { key: "t" + ti + (off ? "@" + off.join(",") : ""), tmpl: t.group, soft: nonSolidPalette.has(t.palette), off }
      }
    }
  }
  const tmpl = templates?.get(stateIdx)
  return tmpl ? { key: "s" + stateIdx, tmpl, soft: nonSolid.has(stateIdx) } : null
}

function collisionBoxesFor(i, stateIdx) {
  const t = templateFor(i, stateIdx)
  if (!t) return []
  let arr = collBoxCache.get(t.key)
  if (arr) return arr
  arr = []
  if (!t.soft) shiftBoxes(templateBoxes(t.tmpl, arr, true), t.off)
  collBoxCache.set(t.key, arr)
  return arr
}

function aimBoxesFor(i, stateIdx) {
  const t = templateFor(i, stateIdx)
  if (!t) return []
  const coll = collisionBoxesFor(i, stateIdx)
  if (coll.length || !t.soft) return coll
  let arr = aimBoxCache.get(t.key)
  if (arr) return arr
  arr = []
  shiftBoxes(templateBoxes(t.tmpl, arr), t.off)
  aimBoxCache.set(t.key, arr)
  return arr
}

// open fence gates have no collision in game: you walk through the cell
const GATE = /_fence_gate$/
const gateOpen = e => !!(e?.id && GATE.test(e.id) && e.properties?.open === "true")
// fluids collide as fluids in walk mode, never as solid boxes
const FLUID_BLOCK = /(^|:)(water|flowing_water|lava|flowing_lava|bubble_column)$/
const isFluidBlock = e => !!(e?.id && FLUID_BLOCK.test(e.id))


// blocked by real collision boxes, not whole cells, so it passes gaps like the game
const _aimBox = new THREE.Box3()
function rayHit(ox, oy, oz, dx, dy, dz, REACH = 80) {
  const structure = current.value
  if (!structure || !root) return null
  const idx = cellIndex()
  const rx = root.position.x, ry = root.position.y, rz = root.position.z
  function shapeT(bx, by, bz, e) {
    const s = shapeFor(e)
    const cx = bx * 16 + rx - 8, cy = by * 16 + ry - 8, cz = bz * 16 + rz - 8
    const t = rayBoxT(ox, oy, oz, dx, dy, dz, cx + s[0], cy + s[1], cz + s[2], cx + s[3], cy + s[4], cz + s[5])
    return t != null && t <= REACH
  }
  let entT = Infinity, entM = null
  for (const m of entityMarkers) {
    const b = boxForEntity(m)
    const t = rayBoxT(ox, oy, oz, dx, dy, dz, b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z)
    if (t != null && t <= REACH && t < entT) {
      entT = t
      entM = m
    }
  }
  let last = ""
  for (let t = 0; t <= REACH; t += 2) {
    const [bx, by, bz] = cellOf(ox + dx * t, oy + dy * t, oz + dz * t)
    const key = bx + "," + by + "," + bz
    if (key === last) continue
    last = key
    const reg = doorByCell.get(key)
    if (reg) {
      if (shapeT(bx, by, bz, structure.palette[reg.b.state])) return entT < t ? { entity: entM } : { door: reg }
      continue
    }
    const i = idx.get(key)
    if (i == null) continue
    const b = blockObject(structure, i)
    const bName = structure.palette[b.state]?.id ?? ""
    if (!state.technical && /(^|:)(barrier|light|structure_void)$/.test(bName)) continue
    const e = structure.palette[b.state]
    if ((isInspectable(bName) || b.nbt?.LootTable || /(^|[:_])spawner$/.test(bName)) && shapeT(bx, by, bz, e)) {
      return entT < t ? { entity: entM } : { container: b }
    }
    const cx = bx * 16 + rx, cy = by * 16 + ry, cz = bz * 16 + rz
    for (const s of aimBoxesFor(i, b.state)) {
      const th = rayBoxT(ox, oy, oz, dx, dy, dz, s[0] + cx, s[1] + cy, s[2] + cz, s[3] + cx, s[4] + cy, s[5] + cz)
      if (th != null && th <= REACH) return entT < th ? { entity: entM } : { block: b }
    }
  }
  return entM ? { entity: entM } : null
}

function tryRingBell(h, ox, oy, oz, dx, dy, dz) {
  if (!h?.block || !root) return false
  const e = current.value?.palette[h.block.state]
  if (!/(^|:)bell$/.test(e?.id ?? "")) return false
  const bx = h.block.pos[0] * 16 + root.position.x - 8
  const by = h.block.pos[1] * 16 + root.position.y - 8
  const bz = h.block.pos[2] * 16 + root.position.z - 8
  const dir = bellRingDir(ox, oy, oz, dx, dy, dz, bx, by, bz, e.properties ?? {})
  if (!dir) return false
  useBooks().ring(h.block.pos, dir)
  return true
}

function ringBell(ox, oy, oz, dx, dy, dz) {
  return tryRingBell(rayHit(ox, oy, oz, dx, dy, dz, 4000), ox, oy, oz, dx, dy, dz)
}

function interact(ox, oy, oz, dx, dy, dz) {
  const h = rayHit(ox, oy, oz, dx, dy, dz)
  if (h?.door) return { toggled: toggleDoor(h.door) }
  if (h?.entity) return { entity: h.entity }
  if (h?.block) tryRingBell(h, ox, oy, oz, dx, dy, dz)
  return h?.container ?? false
}

// vanilla interaction shapes, fixed so pack remodels can't change them; the 3px
// panel sits on the face OPPOSITE the shape direction (DoorBlock boxZ(16,13,16))
const PANEL = {
  north: [0, 0, 13, 16, 16, 16],
  south: [0, 0, 0, 16, 16, 3],
  east: [0, 0, 0, 3, 16, 16],
  west: [13, 0, 0, 16, 16, 16],
  up: [0, 0, 0, 16, 3, 16],
  down: [0, 13, 0, 16, 16, 16]
}
const CW = { north: "east", east: "south", south: "west", west: "north" }
const CCW = { north: "west", west: "south", south: "east", east: "north" }

function shapeFor(e) {
  const name = (e?.id || "").replace(/^minecraft:/, "")
  const p = e?.properties ?? {}
  if (/fence_gate$/.test(name)) {
    const tall = p.in_wall === "true" ? 13 : 16
    return p.facing === "north" || p.facing === "south" ? [0, 0, 6, 16, tall, 10] : [6, 0, 0, 10, tall, 16]
  }
  if (/trapdoor$/.test(name)) {
    if (p.open === "true") return PANEL[p.facing] ?? PANEL.north
    return p.half === "top" ? PANEL.down : PANEL.up
  }
  if (/door$/.test(name)) {
    const dir = p.open === "true" ? (p.hinge === "right" ? CCW[p.facing] : CW[p.facing]) : p.facing
    return PANEL[dir] ?? PANEL.north
  }
  if (/chest$/.test(name)) return [1, 0, 1, 15, 14, 15]
  if (name === "decorated_pot") return [1, 0, 1, 15, 16, 15]
  if (/campfire$/.test(name)) return [0, 0, 0, 16, 7, 16]
  if (name === "brewing_stand") return [1, 0, 1, 15, 14, 15]
  if (/(^|_)shelf$/.test(name)) {
    const f = p.facing ?? "north"
    return f === "north" ? [0, 0, 11, 16, 16, 16]
      : f === "south" ? [0, 0, 0, 16, 16, 5]
      : f === "west" ? [11, 0, 0, 16, 16, 16]
      : [0, 0, 0, 5, 16, 16]
  }
  return [0, 0, 0, 16, 16, 16]
}

// block 0 of a part starts half a block back from the root; a combined load
// boxes each structure rather than the arrangement around them
let outline = null
function outlineBox(off, size) {
  const p = root.position
  return new THREE.Box3(
    new THREE.Vector3(p.x + off[0] * 16 - 8, p.y + off[1] * 16 - 8, p.z + off[2] * 16 - 8),
    new THREE.Vector3(p.x + (off[0] + size[0]) * 16 - 8, p.y + (off[1] + size[1]) * 16 - 8, p.z + (off[2] + size[2]) * 16 - 8)
  )
}

function updateOutline() {
  const s = current.value
  if (sceneApi.view.wireframe !== "outline" || !root || !s?.size) return outline?.hide()
  outline ??= sceneApi.makeOutline()
  const parts = s.__parts?.length ? s.__parts : [{ off: [0, 0, 0], size: s.size }]
  outline.show(parts.map(part => outlineBox(part.off, part.size)))
}

function boxForBlock(b) {
  if (!b || !root) return null
  const s = shapeFor(current.value?.palette[b.state])
  const ox = b.pos[0] * 16 + root.position.x - 8
  const oy = b.pos[1] * 16 + root.position.y - 8
  const oz = b.pos[2] * 16 + root.position.z - 8
  _aimBox.min.set(ox + s[0], oy + s[1], oz + s[2])
  _aimBox.max.set(ox + s[3], oy + s[4], oz + s[5])
  return _aimBox
}

function aimDoor(ox, oy, oz, dx, dy, dz) {
  const h = rayHit(ox, oy, oz, dx, dy, dz)
  if (!h) return null
  if (h.entity) return boxForEntity(h.entity)
  return boxForBlock(h.door ? h.door.b : h.container)
}

function blockEntryAt(wx, wy, wz) {
  const structure = current.value
  if (!structure || !root) return null
  const [bx, by, bz] = cellOf(wx, wy, wz)
  const i = cellIndex().get(bx + "," + by + "," + bz)
  if (i != null) return blockObject(structure, i)
  const bits = structure.__buried
  if (bits) {
    const [sx, sy, sz] = structure.size
    if (bx >= 0 && by >= 0 && bz >= 0 && bx < sx && by < sy && bz < sz) {
      const bi = (bz * sy + by) * sx + bx
      if (bits[bi >> 3] & (1 << (bi & 7))) return { buried: true, pos: [bx, by, bz] }
    }
  }
  return null
}

function blockBoxes(b) {
  const structure = current.value
  const out = []
  if (!structure || !root) return out
  if (b.buried) {
    const p = root.position
    const ox = p.x + b.pos[0] * 16, oy = p.y + b.pos[1] * 16, oz = p.z + b.pos[2] * 16
    out.push({ nx: ox - 8, ny: oy - 8, nz: oz - 8, px: ox + 8, py: oy + 8, pz: oz + 8 })
    return out
  }
  const entry = structure.palette[b.state]
  if (gateOpen(entry) || isFluidBlock(entry)) return out
  const i = cellIndex().get(b.pos.join(","))
  const p = root.position
  const ox = p.x + b.pos[0] * 16, oy = p.y + b.pos[1] * 16, oz = p.z + b.pos[2] * 16
  for (const l of collisionBoxesFor(i, b.state)) out.push({ nx: l[0] + ox, ny: l[1] + oy, nz: l[2] + oz, px: l[3] + ox, py: l[4] + oy, pz: l[5] + oz })
  return out
}

function sceneStats(group) {
  let draws = 0, tris = 0
  group.traverse(o => {
    if (!o.visible || !(o.isMesh || o.isSprite)) return
    const n = o.isInstancedMesh ? o.count : 1
    if (!n) return
    const g = o.geometry
    const indices = g.index?.count ?? g.attributes.position?.count ?? 0
    const mats = [].concat(o.material)
    if (g.groups?.length) {
      for (const grp of g.groups) {
        if (!grp.count || mats[grp.materialIndex]?.visible === false) continue
        draws++
        tris += (grp.count === Infinity ? indices - grp.start : grp.count) / 3 * n
      }
    } else if (mats[0]?.visible !== false) {
      draws++
      tris += indices / 3 * n
    }
  })
  return { draws, tris: Math.round(tris) }
}

function disposeGroup(g) {
  if (!g) return
  g.traverse(o => {
    if (o.isLineSegments && !o.userData.shared) { o.geometry?.dispose(); o.material?.dispose?.(); return }
    if (!o.isMesh || o.userData.shared) return
    if (o.isInstancedMesh || o.isBatchedMesh) o.dispose()
    o.geometry?.dispose()
    // ownsMap: sign canvases only; atlas and library textures are managed elsewhere
    if (o.userData.ownsMap) o.material?.map?.dispose?.()
    for (const m of [].concat(o.material)) m?.dispose?.()
  })
  g.removeFromParent()
}

function disposeBundle(b) {
  sceneApi.animators.delete(b.animator)
  disposeGroup(b.group)
  b.handle?.dispose()
  for (const t of b.markerTextures) t.dispose()
  b.sceneLight?.dispose()
}

function discardFull() {
  if (!fullBundle) return
  disposeBundle(fullBundle)
  fullBundle = null
}

function showFull(on) {
  if (!fullBundle || !root) return false
  fullBundle.group.visible = !!on
  root.visible = !on
  if (on) sceneApi.animators.add(fullBundle.animator)
  else sceneApi.animators.delete(fullBundle.animator)
  return true
}

function restoreFull() {
  if (!fullBundle || state.building) return false
  const old = root, oldHandle = sceneHandle, oldMarkerTex = markerTextures, oldAnimator = animator, oldLight = sceneLight
  ;({ group: root, handle: sceneHandle, inputIdxOf, nonSolidPalette, markerTextures, animator, entityMarkers, doorByCell, sceneLight } = fullBundle)
  current.value = fullBundle.structure
  state.info = fullBundle.info
  updateOutline()
  applyTechnicalVisibility()
  useBooks().refresh()
  root.visible = true
  sceneApi.contentRoots.add(root)
  sceneApi.syncAspect()
  sceneApi.animators.add(animator)
  fullBundle = null
  rootSliced = false
  collBoxCache = new Map()
  aimBoxCache = new Map()
  if (old) {
    sceneApi.contentRoots.delete(old)
    sceneApi.animators.delete(oldAnimator)
    disposeGroup(old)
    oldHandle?.dispose()
    for (const t of oldMarkerTex) t.dispose()
    oldLight?.dispose()
  }
  return true
}

let cancelBuild = false
let draining = null, drained = null
function cancel() {
  if (!state.building) return
  cancelBuild = true
  state.status = "cancelling…"
}

// persisted occlusion masks: import once per assets instance before the first
// build, save back (debounced) when a build grew the cache
const occState = new WeakMap()
async function ensureOcclusionCache(lib, assets) {
  let st = occState.get(assets)
  if (st) return st.ready
  st = {}
  occState.set(assets, st)
  st.ready = (async () => {
    try {
      // the persisted key describes the main stack, so override builds skip it
      st.key = assets === packs.assets.value ? packs.sourcesIdentity() : null
      if (!st.key) return
      const entries = await loadStateCache(st.key)
      if (entries) await lib.importCache(assets, { occlusion: entries })
      st.saved = entries?.length ?? 0
    } catch {}
  })()
  return st.ready
}
// debounced per stack, so a comparison build can't swallow the main one's save
function scheduleOcclusionSave(lib, assets) {
  const st = occState.get(assets)
  if (!st?.key) return
  st.save ??= debounce(async () => {
    try {
      if (packs.assets.value !== assets) return
      const entries = (await lib.exportCache(assets)).occlusion
      if (entries.length > (st.saved ?? 0) + 8) {
        await saveStateCache(st.key, entries)
        st.saved = entries.length
      }
    } catch {}
  }, 2500)
  st.save()
}

let assetsOverride = null
const setAssetsOverride = v => { assetsOverride = v }

let lightDimSource = null
const setLightDimSource = fn => { lightDimSource = fn }
const lightDim = () => lightDimSource?.() ?? state.dimension

let compareSource = null
const setCompareSource = fn => { compareSource = fn }

async function build(structure = source, refit = true, slice = false, fresh = false, onPlace = null) {
  if (draining) await draining
  if (!sessionActive()) return false
  const assets = assetsOverride ?? packs.assets.value
  if (!assets || !structure || state.building) return
  ensureRaw(structure)
  const signal = sessionSignal()
  state.building = true
  cancelBuild = false
  lock(true)
  const prevCurrent = current.value, prevSource = source, prevHasSB = state.hasStructureBlocks, prevInfo = state.info,
    prevInputIdx = inputIdxOf, prevNonSolidPalette = nonSolidPalette
  let newLight = null
  function abort() {
    newLight?.dispose()
    current.value = prevCurrent
    source = prevSource
    state.hasStructureBlocks = prevHasSB
    state.status = ""
    return false
  }
  try {
    source = structure
    structure = fillStructureVoids(structure)
    const techStates = new Set()
    structure.palette.forEach((e, i) => {
      if (e?.id && (JIGSAW.test(e.id) || SB.test(e.id))) techStates.add(i)
    })
    let anyTech = false
    if (techStates.size) {
      const r = structure.raw
      for (let i = 0; i < r.length; i += 4) if (techStates.has(r[i])) { anyTech = true; break }
    }
    state.hasStructureBlocks = anyTech
    // no toggle to reach in minimal, on a manual load, or while comparing, so
    // the structure is shown as handed over rather than silently stripped
    if (state.hideStructureBlocks && !minimal && !state.manual && !compareSource?.()) structure = stripStructureBlocks(structure)
    // sliced blocks are dropped for real (solid cut faces); size and position stay the full structure's
    const unsliced = structure
    if (slice) structure = useSlicers().sliceStructure(structure)
    const slicedApplied = structure !== unsliced
    current.value = structure
    // fresh loads clear the old scene up front so it stops eating frame time
    // during the new build; rebuilds (levels, slicers) keep it until the swap
    if (fresh && (root || fullBundle)) {
      discardFull()
      if (animator) sceneApi.animators.delete(animator)
      if (root) {
        sceneApi.contentRoots.delete(root)
        if (stashNext) {
          stashNext = false
          stashed = { group: root, handle: sceneHandle, markerTextures, animator, light: sceneLight, structure: prevCurrent, info: prevInfo }
        } else {
          disposeGroup(root)
          sceneHandle?.dispose()
          for (const t of markerTextures) t.dispose()
          sceneLight?.dispose()
        }
      }
      root = null
      sceneHandle = null
      markerTextures = []
      animator = null
      sceneLight = null
      rootSliced = false
      sceneApi.setGrids([])
    }
    const lib = await loadLibrary()
    lib.setAnimationRenderer?.(sceneApi.renderer)
    // a new orbit build replaces a suspended stream session's tiles
    const streamS = (await import("./useStream.js")).useStream()
    if (streamS.state.session && !streamS.state.on) streamS.shutdown()
    const [sx, sy, sz] = structure.size
    state.status = "building…"
    state.dimension = /^(the_nether|the_end)$/.test(unsliced.dimension) ? unsliced.dimension : "overworld"
    buildDim = state.fullbright ? "overworld" : (lightDimSource?.() ?? state.dimension)
    await resolveLegacyNames(structure, lib, assets)
    await precomputeMapArt(structure, lib, assets)
    await ensureOcclusionCache(lib, assets)

    // flood filled over what actually builds, so a slice relights; oversized scenes skip it
    if (state.lighting === "world" && !state.fullbright && lib.computeSceneLight && (sx + 2) * (sy + 2) * (sz + 2) <= 58000000) {
      const lightPalette = structure.palette.map(e => {
        if (!e?.id || AIR.test(e.id)) return null
        const name = legacyNames.get(e.id) ?? e.id
        return { id: name, properties: fixLegacyProps(name.replace("minecraft:", ""), e.properties) ?? {} }
      })
      const lraw = structure.raw
      let lit = false
      for (let i = 0; i < lraw.length && !lit; i += 4) lit = !!lightPalette[lraw[i]]
      if (lit) {
        state.status = "lighting…"
        newLight = await lib.computeSceneLight(assets, { palette: lightPalette, raw: lraw }, {
          dimension: buildDim,
          onProgress: (done, total) => {
            if (state.progress?.phase !== "light" || done === total || done - state.progress.done > total / 50) state.progress = { phase: "light", done, total }
          }
        })
        if (cancelBuild) return abort()
        state.status = "building…"
      }
    }

    templates = new Map()
    nonSolid = new Set()
    nonSolidPalette = new Set()
    collBoxCache = new Map()
    aimBoxCache = new Map()
    const isPlane = el => el.from[0] === el.to[0] || el.from[1] === el.to[1] || el.from[2] === el.to[2]

    // doors and loader-variant states keep their own templates outside createScene
    async function buildStateTemplate(stateIdx) {
      if (templates.has(stateIdx)) return templates.get(stateIdx)
      const entry = structure.palette[stateIdx]
      const g = new THREE.Group()
      g.userData.daytime = daytimeUniform
      let tmpl = null
      try {
        const name = legacyNames.get(entry.id) ?? entry.id
        const props = fixLegacyProps(name.replace("minecraft:", ""), entry.properties)
        const block = entry.__block ?? { id: name, properties: props ?? {} }
        const biome = entry.__biome ? { biome: entry.__biome } : null
        let any = false, allPlanes = true
        for (const model of await lib.parseBlockstate(assets, name, { properties: props ?? {}, ...biome })) {
          const data = await lib.resolveModelData(assets, model)
          await lib.loadModel(assets, data, { parent: g, display: {}, lighting: lightingOpt(newLight), animate: false, block, neighbors: block.neighbors })
          if (data?.fluid) continue
          for (const el of data?.elements ?? []) { any = true; if (!isPlane(el)) allPlanes = false }
        }
        if (SOFT_BLOCKS.test(name) || (any && allPlanes && !HARD_BLOCKS.test(name))) nonSolid.add(stateIdx)
        if (g.children.length) tmpl = g
      } catch {}
      templates.set(stateIdx, tmpl)
      return tmpl
    }
    if (lib.ModelLoader) await remapLoaderStates(structure, lib, assets)
    if (cancelBuild) return abort()

    const braw = structure.raw
    const bcount = braw.length >> 2
    const inputPalette = []
    const inputNbt = new Map()
    let inputRaw = null
    let total = 0
    const inputIdx = new Int32Array(bcount).fill(-1)
    const stateCache = new Map()
    const scFor = state => {
      let sc = stateCache.get(state)
      if (sc === undefined) {
        const e = structure.palette[state]
        if (!e?.id || AIR.test(e.id) || isOpenable(e) || e.__loaderKey) sc = null
        else {
          const name = legacyNames.get(e.id) ?? e.id
          const short = name.replace(/^minecraft:/, "")
          sc = {
            name,
            props: fixLegacyProps(short, e.properties),
            biome: e.__biome,
            isShelf: /(^|_)shelf$/.test(short),
            isBanner: /(^|_)banner$/.test(short),
            solid: false,
            flat: -1
          }
        }
        stateCache.set(state, sc)
      }
      return sc
    }
    let placeable = 0
    let inBounds = true
    for (let i = 0; i < braw.length; i += 4) {
      if (!scFor(braw[i])) continue
      placeable++
      const x = braw[i + 1], y = braw[i + 2], z = braw[i + 3]
      if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) inBounds = false
    }
    // enclosure drop on a dense solid mask: blocks buried under fully-occluding
    // neighbors on every side never materialize as entries; buried cells read
    // as absent afterwards (no template, no collision), which only ever affects
    // blocks nothing can reach or see
    let buriedOcclusion = null
    let enc = null
    if (lib.fullyOccludes && placeable > 20000 && inBounds && sx * sy * sz <= 50_000_000) {
      for (const [state, sc] of stateCache) {
        if (!sc) continue
        const e = structure.palette[state]
        sc.solid = await lib.fullyOccludes({ id: sc.name, properties: sc.props ?? undefined, assets }).catch(() => false)
      }
      if (cancelBuild) return abort()
      const w = sx, h = sy, d = sz
      const solid = new Uint8Array(w * h * d)
      for (let i = 0; i < braw.length; i += 4) {
        const sc = stateCache.get(braw[i])
        if (!sc || !sc.solid) continue
        solid[(braw[i + 3] * h + braw[i + 2]) * w + braw[i + 1]] = 1
      }
      enc = (x, y, z) => {
        if (x <= 0 || y <= 0 || z <= 0 || x >= w - 1 || y >= h - 1 || z >= d - 1) return false
        const i = (z * h + y) * w + x
        return !!(solid[i - 1] && solid[i + 1] && solid[i - w] && solid[i + w] && solid[i - w * h] && solid[i + w * h])
      }
      buriedOcclusion = (x, y, z) => x >= 0 && y >= 0 && z >= 0 && x < w && y < h && z < d && !!solid[(z * h + y) * w + x]
    }
    // dropped cells keep collision as full cubes (like stream tiles), so noclip
    // or a bad spawn inside sealed terrain bumps out instead of floating in it
    const buriedBits = enc ? new Uint8Array((sx * sy * sz + 7) >> 3) : null
    structure.__buried = buriedBits
    const blockNbt = structure.blockNbt
    const frames = (structure.entities ?? []).filter(e => typeof e.nbt?.id === "string" && FRAME.test(e.nbt.id))
    inputRaw = new Int32Array((placeable + frames.length) * 4)
    for (let i = 0, j = 0; i < bcount; i++, j += 4) {
      const sc = stateCache.get(braw[j])
      if (!sc) continue
      const x = braw[j + 1], y = braw[j + 2], z = braw[j + 3]
      if (enc && enc(x, y, z)) {
        const bi = (z * sy + y) * sx + x
        buriedBits[bi >> 3] |= 1 << (bi & 7)
        continue
      }
      if (sc.flat < 0) {
        const pe = { id: sc.name }
        if (sc.props) pe.properties = sc.props
        if (sc.biome) pe.biome = sc.biome
        sc.flat = inputPalette.length
        inputPalette.push(pe)
      }
      if (sc.isShelf || sc.isBanner) {
        const nbt = blockNbt.get(i)
        if (nbt?.Items && sc.isShelf) {
          const items = nbt.Items.filter(it => typeof it?.id === "string" && !LIVE_ITEM.test(it.id))
          if (items.length) inputNbt.set(total, { Items: items, align_items_to_bottom: nbt.align_items_to_bottom })
        }
        if ((nbt?.patterns || nbt?.Patterns) && sc.isBanner) {
          inputNbt.set(total, { patterns: nbt.patterns ?? nbt.Patterns })
        }
      }
      inputIdx[i] = total
      inputRaw[total * 4] = sc.flat
      inputRaw[total * 4 + 1] = x
      inputRaw[total * 4 + 2] = y
      inputRaw[total * 4 + 3] = z
      total++
    }
    // frame models ride the main scene mesh as blocks (facing blockstates are a
    // lib override); only the contained item stays an entity attachment
    for (const e of frames) {
      const id = e.nbt.id
      const item = e.nbt.Item?.id ?? ""
      const invisible = Number(e.nbt.Invisible ?? 0) === 1
      if (invisible && (!item || LIVE_ITEM.test(item))) continue
      const map = /(^|:)filled_map$/.test(item)
      inputPalette.push({
        id: id.includes("glow") ? "minecraft:glow_item_frame" : "minecraft:item_frame",
        overlay: true,
        properties: {
          facing: FACING6[Number(e.nbt.Facing ?? 3)] ?? "south",
          map: map ? "true" : "false"
        }
      })
      if (typeof item === "string" && item && !LIVE_ITEM.test(item)) {
        const nbt = { Item: e.nbt.Item, ItemRotation: e.nbt.ItemRotation }
        if (invisible) nbt.Invisible = 1
        inputNbt.set(total, nbt)
      }
      inputRaw[total * 4] = inputPalette.length - 1
      inputRaw[total * 4 + 1] = Math.floor(e.pos[0])
      inputRaw[total * 4 + 2] = Math.floor(e.pos[1])
      inputRaw[total * 4 + 3] = Math.floor(e.pos[2])
      total++
    }
    const inputBlocks = { palette: inputPalette, raw: inputRaw.subarray(0, total * 4), blockNbt: inputNbt }

    const perfCal = loadPerf()
    let warnedOnce = false
    if (draining || !await restoreGateCheck(total)) return abort()
    if (perfCal) {
      const estMs = total * (perfCal.b + perfCal.o)
      if (estMs > WARN_MS) {
        warnedOnce = true
        if (draining || !await askWarn(estMs)) return abort()
      }
    }
    const tBuild = performance.now()
    let tOpt = null

    // reactive progress writes re-render the status bar, so cap them at ~25/s
    let progT = 0
    const setProgress = (status, progress) => {
      const now = performance.now()
      if (now - progT < 40 && progress.phase === state.progress?.phase) return
      progT = now
      state.status = status
      state.progress = progress
    }

    const handle = await lib.createScene(assets, inputBlocks, {
      mapArt: async (id, info) => {
        const colors = id != null ? await useWorld().readMap(id) : null
        if (colors) return lib.renderMapColors(assets, colors)
        return mapArtFor(Math.floor(info?.pos?.[0] ?? 0), Math.floor(info?.pos?.[1] ?? 0), Math.floor(info?.pos?.[2] ?? 0), info?.facing ?? "north", id)
      },
      lighting: state.lighting === "world" ? { dimension: buildDim, light: newLight ?? false, daytime: state.daytime } : state.lighting,
      keepTemplates: true,
      technical: true,
      mipmaps: 4,
      animate: false,
      origin: structure.worldOrigin ?? [0, 0, 0],
      randomOffset: true,
      externalOcclusion: buriedOcclusion,
      onProgress: (stage, done, tot) => {
        if (stage.name === "optimize") {
          tOpt ??= performance.now()
          setProgress(`optimising… ${Math.round(done / tot * 100)}%`, { phase: "optimise", done, total: tot })
        } else if (stage.name === "light") {
          setProgress("lighting…", { phase: "light", done, total: tot })
        } else {
          const f = stage.name === "parse" ? done / tot * 0.15 : 0.15 + done / tot * 0.85
          setProgress(`building… ${Math.round(f * 100)}%`, { phase: "build", done: Math.round(f * 10000), total: 10000 })
        }
        // uncalibrated runs project from live progress; declining the dialog cancels the build
        if (!warnedOnce && !perfCal && stage.name !== "optimize") {
          const elapsed = performance.now() - tBuild
          const overall = (stage.index + done / tot) / stage.count
          if (elapsed > 1500 && overall > 0.02) {
            warnedOnce = true
            const projected = elapsed / overall
            if (projected > WARN_MS && !draining) askWarn(projected).then(ok => { if (!ok) cancelBuild = true })
          }
        }
      },
      shouldCancel: () => cancelBuild
    })
    if (!handle || cancelBuild) {
      handle?.dispose()
      return abort()
    }

    for (let pi = 0; pi < handle.palette.length; pi++) {
      try {
        const id = handle.palette[pi].id
        let any = false, allPlanes = true
        for (const model of handle.palette[pi].models) {
          if (model?.fluid) continue
          const data = await lib.resolveModelData(assets, model)
          for (const el of data?.elements ?? []) { any = true; if (!isPlane(el)) allPlanes = false }
        }
        if (SOFT_BLOCKS.test(id) || (any && allPlanes && !HARD_BLOCKS.test(id))) nonSolidPalette.add(pi)
      } catch {}
    }
    if (cancelBuild) {
      handle.dispose()
      return abort()
    }

    // a centre ≡ 8 (mod 16) keeps block-centred templates on the grid lattice
    const gridCentre = v => Math.round((v - 8) / 16) * 16 + 8
    const position = new THREE.Vector3(gridCentre(-(sx - 1) * 8), 8, gridCentre(-(sz - 1) * 8))
    newLight?.setOffset(position)

    const doorEntries = []
    for (let i = 0, j = 0; i < bcount; i++, j += 4) {
      if (!isOpenable(structure.palette[braw[j]])) continue
      const b = blockObject(structure, i)
      const openIdx = stateWithOpen(structure, b.state, "true")
      const closedIdx = stateWithOpen(structure, b.state, "false")
      await buildStateTemplate(openIdx)
      await buildStateTemplate(closedIdx)
      doorEntries.push({ b, bi: i, openIdx, closedIdx })
      if (cancelBuild) {
        handle.dispose()
        return abort()
      }
    }

    // multi-part states and uvlock rotations (baked UVs) can't share: per-state fallback
    stateRender = new Map()
    canonDoorTmpl = new Map()
    for (const e of doorEntries) {
      for (const stateIdx of [e.openIdx, e.closedIdx]) {
        if (stateRender.has(stateIdx)) continue
        const entry = structure.palette[stateIdx]
        let key = null
        const rot = new THREE.Matrix4()
        try {
          const name = legacyNames.get(entry.id) ?? entry.id
          const props = fixLegacyProps(name.replace("minecraft:", ""), entry.properties)
          const models = await lib.parseBlockstate(assets, name, { properties: props ?? {} })
          const m = models.length === 1 ? models[0] : null
          if (m && !(m.uvlock && (m.x || m.y || m.z))) {
            key = JSON.stringify({ ...m, x: 0, y: 0, z: 0 })
            // same convention loadModel bakes: rotation.set(-x, -y, z, "ZYX")
            rot.makeRotationFromEuler(new THREE.Euler(
              THREE.MathUtils.degToRad(-(m.x ?? 0)),
              THREE.MathUtils.degToRad(-(m.y ?? 0)),
              THREE.MathUtils.degToRad(m.z ?? 0), "ZYX"))
            if (!canonDoorTmpl.has(key)) {
              const g = new THREE.Group()
              g.userData.daytime = daytimeUniform
              const data = await lib.resolveModelData(assets, { ...m, x: 0, y: 0, z: 0 })
              await lib.loadModel(assets, data, { parent: g, display: {}, lighting: lightingOpt(newLight), animate: false })
              canonDoorTmpl.set(key, g.children.length ? g : null)
            }
            if (!canonDoorTmpl.get(key)) key = null
          }
        } catch {}
        if (!key) {
          key = "state:" + stateIdx
          rot.identity()
          canonDoorTmpl.set(key, templates.get(stateIdx))
        }
        stateRender.set(stateIdx, { key, rot })
      }
    }

    let loaderCount = 0
    for (let j = 0; j < braw.length; j += 4) {
      if (!structure.palette[braw[j]]?.__loaderKey) continue
      const tmpl = await buildStateTemplate(braw[j])
      if (cancelBuild) {
        handle.dispose()
        return abort()
      }
      if (!tmpl) continue
      const inst = tmpl.clone()
      inst.position.set(braw[j + 1] * 16, braw[j + 2] * 16, braw[j + 3] * 16)
      handle.group.add(inst)
      loaderCount++
    }
    if (draining) {
      handle.dispose()
      return abort()
    }

    // tiny builds are all fixed cost and would poison the per-block rates
    if (total >= 2000 && tOpt) savePerf((tOpt - tBuild) / total, (performance.now() - tOpt) / total)
    handle.group.position.copy(position)
    const next = handle.group
    const placedCount = total + doorEntries.length + loaderCount

    const old = root, oldHandle = sceneHandle, oldMarkerTex = markerTextures,
      oldAnimator = animator, oldMarkers = entityMarkers, oldDoors = doorByCell, oldLight = sceneLight
    root = next
    sceneHandle = handle
    inputIdxOf = inputIdx
    sceneLight = newLight
    markerTextures = []
    attachDoors(doorEntries)
    await attachEntities(structure, lib, assets)
    await attachSpawnerEggs(structure, lib, assets)
    await attachShelves(structure, lib, assets)
    attachMarkerSprites()
    try {
      const signs = await makeSignTexts(structure)
      if (signs) root.add(signs)
    } catch {}
    if (draining) {
      if (old) {
        sceneApi.contentRoots.delete(old)
        disposeGroup(old)
        oldHandle?.dispose()
        for (const t of oldMarkerTex) t.dispose()
        oldLight?.dispose()
      }
      return false
    }
    sceneApi.scene.add(root)
    sceneApi.contentRoots.add(root)
    sceneApi.syncAspect()
    if (old) sceneApi.contentRoots.delete(old)
    onPlace?.(root)
    state.landed++
    if (animator) sceneApi.animators.delete(animator)
    const whole = [{ off: [0, 0, 0], size: structure.size }]
    let parts = structure.__parts?.filter(p => p.grid !== false) ?? whole
    if (!parts.length) parts = whole
    // cave cells are clipped to the grid footprint so the outline closes along the grid edge
    let caveWire = null
    if (structure.cave) {
      const c = structure.cave
      const p0 = parts[0]
      const gw = p0.size[0] + 6, gd = p0.size[2] + 6
      const xMin = p0.off[0] - 3, zMin = p0.off[2] - 3
      const cells = new Set()
      for (const [x, z] of c.cells) {
        if (x >= xMin && x < xMin + gw && z >= zMin && z < zMin + gd) cells.add(x + "," + z)
      }
      const segs = []
      for (const k of cells) {
        const [x, z] = k.split(",").map(Number)
        if (!cells.has((x - 1) + "," + z)) segs.push([x, z, x, z + 1])
        if (!cells.has((x + 1) + "," + z)) segs.push([x + 1, z, x + 1, z + 1])
        if (!cells.has(x + "," + (z - 1))) segs.push([x, z, x + 1, z])
        if (!cells.has(x + "," + (z + 1))) segs.push([x, z + 1, x + 1, z + 1])
      }
      const tx = v => position.x + v * 16 - 8, tz = v => position.z + v * 16 - 8
      caveWire = {
        segments: segs.map(([x0, z0, x1, z1]) => [tx(x0), tz(z0), tx(x1), tz(z1)]),
        y0: position.y + c.y0 * 16 - 8.01,
        y1: position.y + c.y1 * 16 - 8,
        has: (wx, wz) => cells.has(Math.floor((wx - position.x + 8) / 16) + "," + Math.floor((wz - position.z + 8) / 16))
      }
    }
    sceneApi.setGrids(parts.map(p => {
      const gw = p.size[0] + 6, gd = p.size[2] + 6
      return {
        x: position.x + (p.off[0] - 3) * 16 - 8,
        z: position.z + (p.off[2] - 3) * 16 - 8,
        y: position.y + p.off[1] * 16 - 8.01,
        w: gw,
        d: gd,
        label: p.name
      }
    }), caveWire)
    if (refit) sceneApi.fit()
    animator = lib.createAnimator(root)
    sceneApi.animators.add(animator)
    useSlicers().onBuild(root, position, [sx, sy, sz], slicedApplied)
    // shader compiles land here in parallel instead of stalling the first visible frame
    try { await sceneApi.renderer.compileAsync(root, sceneApi.perspCam, sceneApi.scene) } catch {}
    updateOutline()
    state.info = {
      size: `${sx}×${sy}×${sz}`,
      blocks: placedCount,
      palette: handle.palette.length,
      ...sceneStats(root)
    }
    applyTechnicalVisibility()
    useBooks().refresh()
    scheduleOcclusionSave(lib, assets)
    state.status = ""
    // a new source (or a full build of the same one) invalidates the kept full build
    if (prevSource !== source || !slicedApplied) discardFull()
    if (slicedApplied && old && prevSource === source && !rootSliced && !fullBundle) {
      old.visible = false
      fullBundle = {
        group: old, handle: oldHandle, inputIdxOf: prevInputIdx, nonSolidPalette: prevNonSolidPalette,
        markerTextures: oldMarkerTex, animator: oldAnimator,
        structure: prevCurrent, info: prevInfo, entityMarkers: oldMarkers, doorByCell: oldDoors, sceneLight: oldLight
      }
    } else if (old) {
      disposeGroup(old)
      oldHandle?.dispose()
      for (const t of oldMarkerTex) t.dispose()
      oldLight?.dispose()
    }
    if (fullBundle) {
      fullBundle.group.visible = false
      sceneApi.animators.delete(fullBundle.animator)
    }
    rootSliced = slicedApplied
    return true
  } finally {
    state.building = false
    state.progress = null
    if (!signal.aborted) lock(false)
    if (draining) {
      loadLibrary().then(lib => lib.disposeMapArt?.(assets))
      dropScene()
      const done = drained
      draining = drained = null
      done()
    }
  }
}

// scenes always build the icons; the toggle only flips their visibility, so
// no rebuild. icons are the billboard meshes, kept unmerged by the optimizer
function applyTechnicalVisibility() {
  root?.traverse(o => {
    if (o.userData.outline) { o.visible = state.structureVoids; return }
    if (o.isMesh && o.userData.billboard) o.visible = state.technical
  })
}

async function exportCurrent(format, name) {
  if (!root || state.building) return
  const signal = sessionSignal()
  lock(true)
  state.status = "exporting…"
  try {
    await exportScene({ format, name, root })
    if (!signal.aborted) state.status = ""
  } catch (err) {
    if (!signal.aborted) state.status = `export failed: ${err}`
  } finally {
    if (!signal.aborted) lock(false)
  }
}

function stashNextBuild() {
  stashNext = true
}

function takeStash() {
  const s = stashed
  stashed = null
  stashNext = false
  return s
}

function disposeStash(s) {
  if (!s) return
  sceneApi.animators.delete(s.animator)
  sceneApi.contentRoots.delete(s.group)
  disposeGroup(s.group)
  s.handle?.dispose()
  for (const t of s.markerTextures ?? []) t.dispose()
  s.light?.dispose()
}

function dropScene() {
  discardFull()
  disposeStash(stashed)
  stashed = null
  stashNext = false
  if (animator) sceneApi.animators.delete(animator)
  if (root) {
    sceneApi.contentRoots.delete(root)
    disposeGroup(root)
  }
  sceneHandle?.dispose()
  for (const t of markerTextures) t.dispose()
  sceneLight?.dispose()
  outline?.hide()
  root = sceneHandle = animator = sceneLight = null
  markerTextures = []
  current.value = null
  source = null
  inputIdxOf = null
  templates = null
  nonSolid = new Set()
  nonSolidPalette = new Set()
  entityMarkers = []
  pendingMarkers = []
  doorByCell = new Map()
  doorSlots = new Map()
  stateRender = new Map()
  canonDoorTmpl = new Map()
  blockMap = blockMapFor = null
  rootSliced = false
  clockFrames = []
  frameCtx = null
  buildDim = "overworld"
  mapArtCache = new Map()
  collBoxCache = new Map()
  aimBoxCache = new Map()
  Object.assign(state, buildStatus())
}

const getRoot = () => root
const getTemplates = () => templates
const getNonSolid = () => nonSolid

async function clearMapArt() {
  try { (await loadLibrary()).disposeMapArt?.(packs.assets.value) } catch {}
}

export function useBuild() {
  return {
    state, current, build, cancel, answerWarn, setRestoreGate, restoreGateCheck, getRoot, getTemplates, getNonSolid, showFull, restoreFull,
    stashNextBuild, takeStash, disposeStash, setAssetsOverride, setLightDimSource, lightDim, setCompareSource,
    blockAt, blockEntryAt, boxForBlock, boxForEntity, boxForEntityData, markerUnderRay, rayHit, interact, aimDoor, blockBoxes, ringBell, exportCurrent, clearMapArt
  }
}

onSession(() => {
  FORCE = new URLSearchParams(location.search).has("force")
  Object.assign(state, settings())
  savedDaytime = DEFAULT_DAYTIME
  daytimeUniform.value = state.daytime
  restoreGate = restoreGateAsked = false
  assetsOverride = null

  // each build carries its own uniform, so the stashed half needs the time too
  watch(() => state.daytime, v => {
    daytimeUniform.value = v
    for (const g of sceneApi.contentRoots) if (g.userData.daytime) g.userData.daytime.value = v
    clocksSoon()
  })
  watch(() => state.fullbright, on => {
    if (on) {
      savedDaytime = state.daytime
      state.daytime = DEFAULT_DAYTIME
    } else {
      state.daytime = savedDaytime
    }
  })
  watch(() => sceneApi.view.wireframe, updateOutline)
  watch(() => [state.lighting, state.fullbright], async () => {
    const stream = (await import("./useStream.js")).useStream()
    if (stream.state.session) return stream.restyle()
    build(undefined, false)
  })
  watch(() => state.hideStructureBlocks, v => {
    localStorage.setItem("hideStructureBlocks", String(v))
    build(undefined, false)
  })
  watch(() => state.structureVoids, v => {
    localStorage.setItem("structureVoids", String(v))
    applyTechnicalVisibility()
    build(undefined, false)
  })
  watch(() => state.technical, v => {
    localStorage.setItem("technicalBlocks", String(v))
    applyTechnicalVisibility()
  })

  return () => {
    clocksSoon.cancel()
    answerWarn(false)
    if (state.building) {
      cancelBuild = true
      draining ??= new Promise(r => { drained = r })
    } else dropScene()
  }
})
