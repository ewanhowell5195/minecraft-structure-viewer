import { reactive, readonly, shallowRef } from "vue"
import { loadLibrary } from "../lib.js"
import { usePacks } from "./usePacks.js"
import { useStructures } from "./useStructures.js"
import { useBuild } from "./useBuild.js"
import { useSession } from "./useSession.js"
import { useLock } from "./useLock.js"
import { read, readNBT } from "minecraft-block-reader"
import { useWorld } from "./useWorld.js"
import { fixBuiltin, GENERATED } from "../generators/builtin.js"
import { makeDebug } from "../debug.js"
import { yieldTask } from "../yield.js"
import { useFeatures } from "./useFeatures.js"
import { generateFeature } from "../features/index.js"
import { STRUCT_VOID, fileBase, mix, pathDimension, rand32, rnd, structureName } from "../transforms.js"
import { saveBlob } from "../download.js"
import { writeZip } from "minecraft-asset-loader"
import { gzip, writeStructure } from "../nbtwrite.js"
import { paramUrl, setParams, writeUrl } from "../params.js"
import { VIEWER_PATH } from "../history.js"
import { isRemote, prefetchRemote, fetchRemote, remoteName } from "../remote.js"
import { applyProcessors } from "../processors.js"
import { useProcessors } from "./useProcessors.js"
import { cacheFile, uncache } from "../userCache.js"
import { applyLegacyRenames, applyPreFlattening } from "../legacyRenames.js"
import { blockCount } from "../blocklist.js"
import { onSession } from "../session.js"

const COMBINE_AIR = /(^|:)(air|cave_air|void_air|structure_void)$/

const packs = usePacks()
const structures = useStructures()
const buildApi = useBuild()
const session = useSession()
const procs = useProcessors()
const { locked, withLock } = useLock()

const structure = buildApi.current
const defaults = () => ({ name: "", error: "", reading: null, field: null, file: "", count: 0 })
const state = reactive(defaults())

let loaded = []
let epoch = 0

let cancelRead = false
function cancelReading() { cancelRead = true }
const setReading = v => {
  if (v && !state.reading) cancelRead = false
  state.reading = v
}
const readCancelled = () => cancelRead
async function readMany(rels, reuse, mk, label) {
  mk ??= async rel => {
    const s = await readVanilla(rel)
    return s ? { structure: s, name: rel, rel } : null
  }
  const at = epoch
  cancelRead = false
  state.reading = { done: 0, total: rels.length, label }
  try {
    const entries = []
    let blocks = 0
    for (const rel of rels) {
      const e = reuse?.get(rel) ?? await mk(rel)
      if (e) {
        entries.push(e)
        blocks += e.structure ? blockCount(e.structure) : 0
        if (!await buildApi.restoreGateCheck(blocks)) return null
      }
      if (at !== epoch) return null
      if (++state.reading.done % 25 === 0) {
        await yieldTask()
        if (cancelRead) return null
      }
    }
    return entries
  } finally {
    if (at === epoch) state.reading = null
  }
}

// structure names never start with "!", so the marker is unambiguous
async function encodeRels(rels) {
  const stream = new Blob([rels.join(",")]).stream().pipeThrough(new CompressionStream("deflate-raw"))
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  let s = ""
  for (const b of bytes) s += String.fromCharCode(b)
  return "!" + btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export async function decodeStructureParam(param) {
  if (!param) return []
  if (!param.startsWith("!")) return param.split(",")
  try {
    const bin = atob(param.slice(1).replaceAll("-", "+").replaceAll("_", "/"))
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0))
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
    return (await new Response(stream).text()).split(",")
  } catch {
    return []
  }
}

export function parseSeedParam(param) {
  if (param == null || !/^[0-9a-f]{1,8}$/i.test(param)) return undefined
  return parseInt(param, 16) >>> 0
}

// start-up and popstate-driven loads replace instead of pushing, so history
// never gains duplicate or looping entries
let navigatingHistory = false

const DEFAULT_RELS = [
  "minecraft/village/plains/houses/plains_small_house_1",
  "minecraft/igloo/igloo_top"
]
let implicitLoad = false

let initializing = false
export function beginInit() { initializing = true; buildApi.setRestoreGate(true) }
export function endInit() { initializing = false; buildApi.setRestoreGate(false) }

// compare's internal reloads replace the url rather than stacking history
let quietLoad = false
const setQuietLoads = on => { quietLoad = on }

async function loadDefault() {
  const rel = DEFAULT_RELS.find(r => structures.has(r))
  if (!rel) return
  implicitLoad = true
  try {
    await loadVanilla(rel)
  } finally {
    implicitLoad = false
  }
}

function setStructureParam(rel, featureRel, featureSeed, featureField, keepWorldParams = false) {
  if (navigatingHistory || implicitLoad) return
  const key = p => p.get("structure") + "|" + p.get("feature")
  const before = key(new URLSearchParams(location.search))
  const u = paramUrl({
    structure: rel || null,
    compare: null,
    feature: featureRel || null,
    fseed: featureRel && featureSeed ? featureSeed.toString(16) : null,
    field: !!(featureRel && featureField),
    // a load resets any level session; its params must not leak to the next one
    seed: null,
    level: null,
    debug: null,
    ...!keepWorldParams && { wy: null, wsel: null, wloaded: null }
  })
  const changed = key(u.searchParams) !== before
  writeUrl(u, changed && !initializing && !quietLoad)
}

async function onPopState() {
  if (location.pathname !== VIEWER_PATH) return
  const params = new URLSearchParams(location.search)
  navigatingHistory = true
  try {
    // the load starts a fresh session, so hand it the seed before it does
    session.adoptUrlSession(params.get("seed"), params.get("level"))
    const debug = params.get("debug")
    if (debug != null) {
      await loadDebug(debug)
      return
    }
    const feature = params.get("feature")
    if (feature != null) {
      const fseed = parseSeedParam(params.get("fseed"))
      if (feature.includes(",")) await loadFeatures(feature.split(","))
      else if (params.get("field") != null) await loadFeatureField(feature, fseed)
      else await loadFeature(feature, fseed)
      return
    }
    // the panel follows history: leaving a comparison disarms it, re-entering re-arms
    const comparePacks = (await import("./useComparePacks.js")).useComparePacks()
    const compare = (await import("./useCompare.js")).useCompare()
    const cversion = params.get("cversion")
    if (!cversion && comparePacks.state.armed) await compare.stop()
    const rels = (await decodeStructureParam(params.get("structure"))).filter(r => isRemote(r) || structures.has(r))
    if (rels.length > 1 || rels.some(isRemote)) await loadMany(rels)
    else if (rels.length === 1) await loadVanilla(rels[0])
    else await loadDefault()
    if (cversion) {
      // arming rebuilds the pair on its own; an unchanged panel needs the nudge
      const same = comparePacks.state.armed && comparePacks.paramValue() === cversion
      await comparePacks.fromParam(cversion)
      if (same && rels.length === 1) await compare.enterVersion(rels[0])
      return
    }
    const against = params.get("compare")
    if (against && rels.length === 1 && structures.has(against)) {
      await compare.enter(against)
    }
  } finally {
    navigatingHistory = false
  }
}

async function packLoaded() {
  const GAP = 3
  const paths = loaded.map(e => e.name.split("/"))
  let common = 0
  while (paths.every(p => p.length - 1 > common && p[common] === paths[0][common])) common++
  const cells = loaded.map(({ structure: s, name }, i) => ({
    s,
    name: paths[i].slice(common).join("/"),
    path: name,
    gw: s.size[0] + 6,
    gd: s.size[2] + 6
  }))
  const W = Math.max(Math.ceil(Math.sqrt(cells.reduce((a, c) => a + (c.gw + GAP) * (c.gd + GAP), 0))), ...cells.map(c => c.gw))
  const placed = []
  const B = 128
  const buckets = new Map()
  function addRect(p) {
    for (let bx = Math.floor(p.x / B); bx <= Math.floor((p.x + p.w) / B); bx++)
      for (let bz = Math.floor(p.z / B); bz <= Math.floor((p.z + p.d) / B); bz++) {
        const k = bx + "," + bz
        let arr = buckets.get(k)
        if (!arr) buckets.set(k, arr = [])
        arr.push(p)
      }
  }
  let stamp = 0
  function fits(x, z, w, d) {
    if (x < 0 || x + w > W) return false
    stamp++
    for (let bx = Math.floor((x - GAP) / B); bx <= Math.floor((x + w + GAP) / B); bx++)
      for (let bz = Math.floor((z - GAP) / B); bz <= Math.floor((z + d + GAP) / B); bz++) {
        const arr = buckets.get(bx + "," + bz)
        if (!arr) continue
        for (const p of arr) {
          if (p.stamp === stamp) continue
          p.stamp = stamp
          if (x < p.x + p.w + GAP && p.x < x + w + GAP && z < p.z + p.d + GAP && p.z < z + d + GAP) return false
        }
      }
    return true
  }
  const parts = []
  let sliceT = performance.now()
  for (const c of cells) {
    if (performance.now() - sliceT > 40) {
      await yieldTask()
      sliceT = performance.now()
    }
    const candidates = [[0, 0]]
    for (const p of placed) candidates.push([p.x + p.w + GAP, p.z], [p.x, p.z + p.d + GAP])
    let best = null
    for (const [x, z] of candidates) {
      if (best && (z > best[1] || (z === best[1] && x >= best[0]))) continue
      if (!fits(x, z, c.gw, c.gd)) continue
      best = [x, z]
    }
    best ??= [0, Math.max(0, ...placed.map(p => p.z + p.d + GAP))]
    const rect = { x: best[0], z: best[1], w: c.gw, d: c.gd }
    placed.push(rect)
    addRect(rect)
    parts.push({ s: c.s, name: c.name, path: c.path, off: [best[0] + 3, 0, best[1] + 3], size: c.s.size })
  }
  return mergeParts(parts)
}

async function packField() {
  const GAP = 3
  const innerW = Math.max(...loaded.map(e => e.structure.size[0]))
  const innerD = Math.max(...loaded.map(e => e.structure.size[2]))
  const cellW = innerW + 6, cellD = innerD + 6
  const cols = Math.ceil(Math.sqrt(loaded.length))
  const parts = loaded.map((e, i) => ({
    s: e.structure,
    off: [
      (cols - 1 - i % cols) * (cellW + GAP) + 3 + Math.floor((innerW - e.structure.size[0]) / 2),
      0,
      Math.floor(i / cols) * (cellD + GAP) + 3 + Math.floor((innerD - e.structure.size[2]) / 2)
    ],
    size: e.structure.size
  }))
  return mergeParts(parts)
}

async function mergeParts(parts) {
  const palette = [], byKey = new Map()
  function stateFor(e) {
    const k = e.id + "|" + JSON.stringify(e.properties ?? null) + "|" + (e.__biome ? JSON.stringify(e.__biome) : "")
    let i = byKey.get(k)
    if (i === undefined) {
      i = palette.length
      const entry = e.properties ? { id: e.id, properties: e.properties } : { id: e.id }
      if (e.__biome) entry.__biome = e.__biome
      palette.push(entry)
      byKey.set(k, i)
    }
    return i
  }
  const blocks = []
  const entities = []
  let mx = 1, my = 1, mz = 1
  let merged = 0
  const voids = []
  for (const p of parts) {
    if (++merged % 40 === 0) await yieldTask()
    const map = p.s.palette.map(e => e?.id ? stateFor(e) : 0)
    // air culls like absence, so dropping it is lossless and shrinks all-structure loads
    const drop = p.s.palette.map(e => !e?.id || COMBINE_AIR.test(e.id))
    const isVoid = p.s.palette.map(e => STRUCT_VOID.test(e?.id ?? ""))
    const [sx, sy, sz] = p.size
    const seen = new Uint8Array(sx * sy * sz)
    for (const b of p.s.blocks) {
      if (!isVoid[b.state]) seen[(b.pos[2] * sy + b.pos[1]) * sx + b.pos[0]] = 1
      if (drop[b.state]) continue
      const block = { state: map[b.state], pos: [b.pos[0] + p.off[0], b.pos[1] + p.off[1], b.pos[2] + p.off[2]] }
      if (b.nbt) block.nbt = b.nbt
      blocks.push(block)
    }
    for (let k = 0; k < seen.length; k++) {
      if (!seen[k]) voids.push(k % sx + p.off[0], Math.floor(k / sx) % sy + p.off[1], Math.floor(k / (sx * sy)) + p.off[2])
    }
    for (const e of p.s.entities ?? []) {
      entities.push({ ...e, pos: [e.pos[0] + p.off[0], e.pos[1] + p.off[1], e.pos[2] + p.off[2]] })
    }
    mx = Math.max(mx, p.off[0] + p.size[0])
    my = Math.max(my, p.off[1] + p.size[1])
    mz = Math.max(mz, p.off[2] + p.size[2])
  }
  return {
    size: [mx, my, mz],
    palette, blocks, entities,
    __parts: parts.map(({ off, size, name, path }) => ({ off, size, name, path })),
    __voids: Int32Array.from(voids)
  }
}

function snapshot() {
  return {
    loaded, anchor, name: state.name, field: state.field, url: location.href,
    selected: Array.from(structures.state.selected),
    fselected: Array.from(useFeatures().state.selected)
  }
}
function restore(snap) {
  loaded = snap.loaded
  anchor = snap.anchor
  state.name = snap.name
  state.field = snap.field
  structures.stateMut.selected = snap.selected
  useFeatures().stateMut.selected = snap.fselected
  writeUrl(snap.url)
}

async function apply(refit = true) {
  if (!loaded.length) return
  // any load replaces what is on screen, so a comparison can't survive it
  ;(await import("./useCompare.js")).useCompare().exit()
  // map art carries across anything world-derived; a fresh non-world structure clears it
  const w = useWorld()
  if (!loaded.every(e => e.world || (e.rel && !e.feature && w.hasStructure(e.rel)))) await buildApi.clearMapArt()
  const features = useFeatures()
  state.file = loaded.find(e => e.file)?.name ?? ""
  state.count = loaded.length
  buildApi.state.manual = !loaded.every(e => e.rel && !e.feature && structures.has(e.rel))
  structures.stateMut.selected = loaded.filter(e => e.rel && !e.feature).map(e => e.rel)
  features.stateMut.selected = Array.from(new Set(loaded.filter(e => e.feature).map(e => e.rel)))
  const dims = new Set(loaded.map(e => pathDimension(e.rel)))
  const dim = dims.size === 1 ? dims.values().next().value : ""
  const withDim = s => (dim && !s.dimension && (s.dimension = dim), s)
  if (state.field) {
    const { rel, base } = state.field
    state.name = `${rel} (field of ${loaded.length})`
    setStructureParam(null, rel, base === features.defaultSeed(rel) ? 0 : base, true)
    const s = loaded.length === 1 ? loaded[0].structure : await packField()
    if (await buildApi.build(withDim(s), refit, false, true) === false) return false
    session.endSession()
    return
  }
  if (loaded.length === 1) {
    const { structure: s, name, rel, feature, seed } = loaded[0]
    state.name = name
    if (feature) {
      setStructureParam(null, rel, seed === features.defaultSeed(rel) ? 0 : seed)
      if (await buildApi.build(withDim(s), refit, false, true) === false) return false
      session.endSession()
    } else {
      if (rel) setStructureParam(rel)
      const restoring = session.urlPending()
      if (!restoring && await buildApi.build(withDim(s), refit, false, true) === false) return false
      await session.startSession(withDim(s), name, restoring)
    }
  } else {
    const allFeatures = loaded.every(e => e.feature)
    const allStructures = loaded.every(e => e.rel && !e.feature)
    state.name = `${loaded.length} ${allFeatures ? "features" : allStructures ? "structures" : "items"}`
    if (allFeatures) setStructureParam(null, loaded.map(e => e.rel).join(","))
    else if (allStructures) setStructureParam(await encodeRels(loaded.map(e => e.rel)))
    else setStructureParam(null)
    if (await buildApi.build(withDim(await packLoaded()), refit, false, true) === false) return false
    session.endSession()
  }
}

// structure= entries that are http(s) URLs fetch through the CORS proxy; the
// URL doubles as the rel so history re-encoding and link sharing keep working
async function remoteEntry(url) {
  const bytes = await fetchRemote(url)
  const name = remoteName(url)
  const s = await read(bytes)
  return { structure: s, name: structureName(name), rel: url }
}

// generated builtins have no file behind them, so they can't be saved
const canDownload = rel => !!rel && (structures.hasBytes(rel) || useWorld().hasStructure(rel) || isRemote(rel))

const structureFolder = rel => {
  const path = structures.zipPathOf(rel) ?? useWorld().structurePath(rel)
  return path ? path.slice(0, path.lastIndexOf("/")) : ""
}

const currentOrigin = () => loaded.length === 1 ? loaded[0].origin ?? null : null

const linkTo = params => paramUrl({
  structure: null,
  feature: null,
  fseed: null,
  field: null,
  compare: null,
  seed: null,
  level: null,
  debug: null,
  wy: null,
  wsel: null,
  wloaded: null,
  wdim: null,
  ...currentOrigin()?.version && { version: currentOrigin().version, channel: null },
  ...params
}).href

const structureLink = rel => linkTo({ structure: rel })
const featureLink = rel => linkTo({ feature: rel })

function structureBytesFor(rel) {
  const w = useWorld()
  return w.hasStructure(rel) ? w.structureBytes(rel)
    : isRemote(rel) ? fetchRemote(rel)
    : structures.structureBytes(rel)
}

// a remote rel is a url, so only its filename is usable inside the zip
const nbtName = rel => fileBase(rel).replace(/\.nbt$/i, "") + ".nbt"
const entryName = rel => isRemote(rel) ? nbtName(rel) : rel.replace(/\.nbt$/i, "") + ".nbt"

// generated nbt needs a data version or the game runs every datafixer over it,
// so it borrows one from a real file in the same pack
let packVersion = null, packVersionFor = -1
async function packDataVersion() {
  if (packVersionFor === packs.state.assetsVersion) return packVersion
  packVersionFor = packs.state.assetsVersion
  packVersion = null
  try {
    const rel = structures.state.names.find(r => structures.zipPathOf(r))
    const bytes = rel && await structures.structureBytes(rel)
    if (bytes) packVersion = (await readNBT(bytes))?.DataVersion ?? null
  } catch {}
  return packVersion
}

async function nbtBytes(entry) {
  if (entry.rel && canDownload(entry.rel)) {
    const bytes = await structureBytesFor(entry.rel)
    if (bytes) return bytes
  }
  return entry.structure ? gzip(writeStructure(entry.structure, await packDataVersion())) : null
}

async function saveEntries(entries, zipName) {
  if (!entries.length) return
  if (entries.length === 1) {
    const bytes = await nbtBytes(entries[0])
    if (bytes) saveBlob(new Blob([bytes]), nbtName(entries[0].rel ?? entries[0].name))
    return
  }
  const files = new Map()
  for (const e of entries) {
    const bytes = await nbtBytes(e)
    if (!bytes) continue
    const base = entryName(e.rel ?? e.name).replace(/\.nbt$/i, "")
    let name = base + ".nbt"
    for (let n = 2; files.has(name); n++) name = `${base}_${n}.nbt`
    files.set(name, bytes)
  }
  if (files.size) saveBlob(new Blob([await writeZip(files, { compress: false })]), fileBase(zipName) + ".zip")
}

const downloadStructures = rels => saveEntries(rels.map(rel => ({ rel, name: rel })), "structures")
const downloadLoaded = zipName => saveEntries(loaded.filter(e => e.structure), zipName || "structures")

async function readVanilla(rel) {
  const w = useWorld()
  if (w.hasStructure(rel)) return w.readWorldStructure(rel)
  const loose = await structures.looseBytesOf(rel)
  if (loose) return processVanilla(rel, await read(loose))
  const zp = structures.zipPathOf(rel)
  if (!zp) {
    const gen = GENERATED[rel]
    if (!gen) return null
    return applyLegacyRenames((await gen(undefined, { seed: 0 })).structure, packs.state.baseId)
  }
  const lib = await loadLibrary()
  const s = await processVanilla(rel, await read(await lib.readFile(packs.assets.value, zp)))
  // randomised builtins load deterministically at seed 0; Re-roll picks a fresh seed
  return fixBuiltin(rel, s, 0)
}

// the placement processors (mossify, rot, aging), rolled deterministically per
// rel; the version split runs both halves through it so identical files match
async function processVanilla(rel, s, version = packs.state.baseId) {
  applyPreFlattening(s, version)
  applyLegacyRenames(s, version)
  await structures.computeProcessors()
  const pe = structures.processorEntry(rel)
  if (!pe || !procs.state.on) return s
  return applyProcessors(s, { procs: pe.procs }, rnd(procs.seedOf(rel)))
}

// must match TreeFolder's render order (folders before files); shift ranges span it
function visualOrder() {
  const names = structures.visibleNames()
  if (structures.state.filterText.trim()) return new Map(names.map((n, i) => [n, i]))
  const root = { dirs: new Map(), files: [] }
  for (const rel of names) {
    const parts = rel.split("/")
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { dirs: new Map(), files: [] })
      node = node.dirs.get(parts[i])
    }
    node.files.push(rel)
  }
  const order = new Map()
  function walk(node) {
    for (const child of node.dirs.values()) walk(child)
    for (const rel of node.files) order.set(rel, order.size)
  }
  walk(root)
  return order
}

function sortLoaded(order) {
  loaded.sort((a, b) => (order.get(a.rel) ?? Infinity) - (order.get(b.rel) ?? Infinity))
}

let anchor = null
function clickLoad(cat, rel, ev) {
  if (locked.value) return
  const canCombine = loaded.length > 0 && loaded.every(e => e.rel) && !state.field
  const shift = !!ev?.shiftKey && canCombine, ctrl = !!(ev?.ctrlKey || ev?.metaKey) && canCombine
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      const order = cat.order()
      if (shift && anchor != null && anchor !== rel && order.has(anchor) && order.has(rel)) {
        const [lo, hi] = [order.get(anchor), order.get(rel)].sort((a, b) => a - b)
        const range = Array.from(order.entries()).filter(([, i]) => i >= lo && i <= hi).map(([r]) => r)
        const reuse = new Map(loaded.filter(e => e.rel).map(e => [e.rel, e]))
        const entries = await readMany(range, reuse, cat.entry)
        if (!entries?.length) return
        loaded = entries
      } else if (ctrl && loaded.length) {
        const at = loaded.findIndex(e => e.rel === rel)
        if (at >= 0) {
          if (loaded.length === 1) return
          loaded.splice(at, 1)
        } else {
          const e = await cat.entry(rel)
          if (!e) return
          loaded.push(e)
          sortLoaded(order)
        }
        anchor = rel
      } else {
        const e = await cat.entry(rel)
        if (!e) return
        loaded = [e]
        anchor = rel
      }
      state.field = null
      if (await apply() === false) return restore(snap)
      syncFileCache()
    } catch (err) {
      state.error = `couldn't load: ${err?.message ?? err}`
    }
  })
}

function syncFileCache() {
  if (implicitLoad || initializing) return
  uncache("structure")
  const w = useWorld()
  if (loaded.some(e => e.feature || !e.rel || !w.hasStructure(e.rel))) uncache("world")
}

const structCatalog = {
  order: visualOrder,
  entry: async rel => {
    const s = await readVanilla(rel)
    return s ? { structure: s, name: rel, rel } : null
  }
}

const featureCatalog = {
  order: () => new Map(useFeatures().visibleNames().map((n, i) => [n, i])),
  entry: rel => featureEntry(rel)
}

function loadVanilla(rel, ev) { return clickLoad(structCatalog, rel, ev) }
function clickFeature(rel, ev) { return clickLoad(featureCatalog, rel, ev) }

async function featureEntry(rel, seed) {
  const features = useFeatures()
  const json = await features.readFeature(rel)
  if (!json) return null
  const useSeed = seed ?? features.defaultSeed(rel)
  const loadStruct = async ref => {
    const path = ref.includes(":") ? ref.replace(":", "/") : "minecraft/" + ref
    const zp = structures.zipPathOf(path)
    if (!zp) return null
    const lib = await loadLibrary()
    return read(await lib.readFile(packs.assets.value, zp))
  }
  const s = await generateFeature(rel, json, rnd(useSeed), features.resolvePlaced, loadStruct, { ceiling: await features.ceilingOf(rel) }, features.loadProcessors)
  applyLegacyRenames(s, packs.state.baseId)
  return s.blocks.length ? { structure: s, name: rel, rel, feature: true, seed: useSeed } : null
}

function loadMany(rels) {
  if (locked.value) return
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      const list = Array.from(new Set(rels))
      prefetchRemote(list.filter(isRemote))
      const failed = []
      const entries = await readMany(list, undefined, async rel => {
        if (!isRemote(rel)) {
          const s = await readVanilla(rel)
          return s ? { structure: s, name: rel, rel } : null
        }
        try {
          return await remoteEntry(rel)
        } catch (err) {
          console.warn(`couldn't fetch ${rel}:`, err)
          failed.push(remoteName(rel))
          return null
        }
      }, list.some(isRemote) ? "downloading structures" : undefined)
      if (!entries?.length) {
        if (failed.length) state.error = failed.length === 1 ? `couldn't fetch ${failed[0]}` : `couldn't fetch ${failed.length} structures`
        return
      }
      state.field = null
      loaded = entries
      sortLoaded(visualOrder())
      anchor = loaded.at(-1)?.rel ?? null
      if (await apply() === false) return restore(snap)
      syncFileCache()
    } catch (err) {
      state.error = `couldn't load structures: ${err}`
    }
  })
}

function loadFeature(rel, seed) {
  if (locked.value) return
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      const e = await featureEntry(rel, seed)
      if (!e) return
      state.field = null
      loaded = [e]
      anchor = rel
      if (await apply() === false) return restore(snap)
      syncFileCache()
    } catch (err) {
      state.error = `couldn't generate ${rel}: ${err?.message ?? err}`
    }
  })
}

function loadFeatures(rels, reroll = false) {
  if (locked.value) return
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      const entries = await readMany(Array.from(new Set(rels)), undefined,
        rel => featureEntry(rel, reroll ? rand32() : undefined))
      if (!entries?.length) return
      state.field = null
      loaded = entries
      anchor = loaded.at(-1)?.rel ?? null
      if (await apply() === false) return restore(snap)
      syncFileCache()
    } catch (err) {
      state.error = `couldn't generate features: ${err?.message ?? err}`
    }
  })
}

const FIELD_N = 256

function shapeKey(s) {
  const rows = s.blocks.map(b => {
    const e = s.palette[b.state]
    return `${b.pos[0] - s.anchor[0]},${b.pos[1]},${b.pos[2] - s.anchor[2]}|${e.id}|${e.properties ? JSON.stringify(e.properties) : ""}`
  })
  return rows.sort().join("\n")
}

function loadFeatureField(rel, baseSeed) {
  if (locked.value) return
  const features = useFeatures()
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      const current = loaded.length === 1 && loaded[0].feature && loaded[0].rel === rel ? loaded[0].seed : undefined
      const base = baseSeed ?? current ?? features.defaultSeed(rel)
      cancelRead = false
      state.reading = { done: 0, total: FIELD_N }
      const entries = []
      const seen = new Set()
      try {
        for (let i = 0; i < FIELD_N; i++) {
          const seed = i === 0 ? base : mix(base, i) >>> 0
          const e = await featureEntry(rel, seed)
          if (e) {
            const key = shapeKey(e.structure)
            if (!seen.has(key)) {
              seen.add(key)
              entries.push(e)
            }
          }
          if (++state.reading.done % 8 === 0) {
            await yieldTask()
            if (cancelRead) return
          }
        }
      } finally {
        state.reading = null
      }
      if (!entries.length) return
      entries.sort((a, b) => a.structure.blocks.length - b.structure.blocks.length || a.seed - b.seed)
      state.field = { rel, base }
      loaded = entries
      anchor = rel
      if (await apply() === false) return restore(snap)
      syncFileCache()
    } catch (err) {
      state.error = `couldn't generate ${rel} field: ${err?.message ?? err}`
    }
  })
}

async function closeFile() {
  if (locked.value || !state.file) return
  uncache("structure")
  state.file = ""
  await loadDefault()
}

function loadDebug(kind) {
  if (locked.value) return
  kind = kind && kind !== "1" ? kind : ""
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    const name = kind ? `debug (${kind})` : "debug"
    setStructureParam(null)
    setParams({ debug: kind || "1" })
    state.field = null
    loaded = [{ structure: makeDebug(kind), name }]
    if (await apply() === false) return restore(snap)
    syncFileCache()
  })
}

let fileObj = null

function loadFile(file, cacheIt = true, origin = null) {
  if (!file || locked.value) return
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      const s = await read(file)
      setStructureParam(null)
      state.field = null
      loaded = [{ structure: s, name: structureName(file.name), file: true, origin }]
      if (await apply() === false) return restore(snap)
      fileObj = file
      if (cacheIt) {
        uncache("world")
        cacheFile("structure", file)
      }
    } catch (err) {
      state.error = `couldn't read ${file.name}: ${err}`
    }
  })
}

function loadFiles(files) {
  if (!files?.length || locked.value) return
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      let failed = 0
      const entries = await readMany(files, undefined, async file => {
        try {
          return { structure: await read(file), name: structureName(file.name), file: true }
        } catch (err) {
          console.warn(`couldn't read ${file.name}:`, err)
          failed++
          return null
        }
      }, "reading files")
      if (!entries?.length) {
        if (failed) state.error = failed === 1 ? `couldn't read ${files[0].name}` : `couldn't read any of the ${failed} files`
        return
      }
      setStructureParam(null)
      state.field = null
      loaded = entries
      if (await apply() === false) return restore(snap)
      fileObj = null
      uncache("structure")
      uncache("world")
    } catch (err) {
      state.error = `couldn't load files: ${err}`
    }
  })
}

function loadObject(structure, name, keepWorld = false) {
  if (!structure || locked.value) return
  return withLock(async () => {
    state.error = ""
    const snap = snapshot()
    try {
      setStructureParam(null, undefined, undefined, undefined, keepWorld)
      state.field = null
      loaded = [{ structure, name, world: keepWorld }]
      if (await apply() === false) return restore(snap)
      uncache("structure")
      if (!keepWorld) uncache("world")
    } catch (err) {
      state.error = `couldn't load ${name}: ${err}`
    }
  })
}

async function onAssetsSwapped() {
  if (loaded.length === 1 && loaded[0].rel && structures.has(loaded[0].rel)) {
    try {
      const s = await readVanilla(loaded[0].rel)
      if (s) {
        loaded[0].structure = s
        if (!await session.rebase(s, loaded[0].rel)) await buildApi.build(s, false)
        return
      }
    } catch {}
  } else if (loaded.length > 1) {
    for (const e of loaded) {
      if (!e.rel || !structures.has(e.rel)) continue
      try {
        const s = await readVanilla(e.rel)
        if (s) e.structure = s
      } catch {}
    }
    await buildApi.build(await packLoaded(), false)
    return
  }
  if (structure.value) await buildApi.build(undefined, false)
}
packs.setSwapHandler(onAssetsSwapped)
procs.setReloadHandler(onAssetsSwapped)

export function useStructure() {
  return { state: readonly(state), structure, apply, loadVanilla, loadDefault, loadMany, loadFile, loadFiles, closeFile, loadObject, loadDebug, loadFeature, loadFeatures, loadFeatureField, clickFeature, cancelReading, setReading, readCancelled, setQuietLoads, processVanilla, canDownload, downloadStructures, downloadLoaded, structureFolder, structureLink, featureLink, currentFile: () => loaded.some(e => e.file) ? fileObj : null, currentOrigin }
}

onSession(signal => {
  epoch++
  Object.assign(state, defaults())
  loaded = []
  cancelRead = false
  navigatingHistory = false
  implicitLoad = false
  initializing = false
  quietLoad = false
  anchor = null
  fileObj = null
  addEventListener("popstate", onPopState, { signal })
  return () => {
    epoch++
    cancelReading()
  }
})



