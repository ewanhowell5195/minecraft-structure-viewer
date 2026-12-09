import { reactive, readonly } from "vue"
import * as THREE from "three"
import { loadLibrary } from "../lib.js"
import { usePacks } from "./usePacks.js"
import { useScene } from "./useScene.js"
import { useBuild } from "./useBuild.js"
import { useSlicers } from "./useSlicers.js"
import { useStructures } from "./useStructures.js"
import { useFeatures } from "./useFeatures.js"
import { readLootTable, readTrialSpawnerConfig, rollLoot, sampleTable, stackKey, prettyName, isInspectable } from "../loot.js"
import { legacyItemId } from "../legacyItems.js"
import { parseState } from "../transforms.js"
import { useBooks } from "./useBooks.js"
import { useStream } from "./useStream.js"
import { onSession, sessionSignal } from "../session.js"

const sceneApi = useScene()
const buildApi = useBuild()
const streamApi = useStream()
const packs = usePacks()
const structures = useStructures()

// vanilla gui texture metrics; tiled guis compose header + slot-row strips + bottom, so rows can grow
const KINDS = {
  generic: { tex: "generic_54", texH: 222, tile: true, cols: 9, rows: 3, ox: 7, oy: 17 },
  shulker: { tex: "shulker_box", texH: 166, cols: 9, rows: 3, ox: 7, oy: 17 },
  dispenser: { tex: "dispenser", texH: 166, cols: 3, rows: 3, ox: 61, oy: 16 },
  hopper: { tex: "hopper", texH: 133, cols: 5, rows: 1, ox: 43, oy: 19 }
}

const capOf = kind => kind.cols * kind.rows

function nbtStack(it, slot) {
  const id = legacyItemId(it.id, it.Damage, packs.state.baseId)
  let components = it.components
  if (!components && it.tag?.Potion) components = { "minecraft:potion_contents": { potion: it.tag.Potion } }
  return { id, count: Number(it.count ?? it.Count ?? 1), components, tag: it.tag, slot }
}

const CAPACITY = [
  [/(^|_)shulker_box$/, 27],
  [/^(chest|trapped_chest|barrel)$/, 27],
  [/^(dispenser|dropper|crafter)$/, 9],
  [/^chiseled_bookshelf$/, 6],
  [/^(hopper|brewing_stand)$/, 5],
  [/^(campfire|soul_campfire)$/, 4],
  [/(^|_)shelf$/, 3],
  [/^(furnace|blast_furnace|smoker)$/, 3],
  [/^(decorated_pot|lectern|jukebox|suspicious_sand|suspicious_gravel)$/, 1]
]

function capacityOf(name) {
  for (const [test, cap] of CAPACITY) if (test.test(name)) return cap
  return 27
}

function kindOf(name) {
  const n = name.replace(/^minecraft:/, "")
  if (/shulker_box$/.test(n)) return KINDS.shulker
  const cap = capacityOf(n)
  if (cap <= 5) return KINDS.hopper
  if (cap <= 9) return KINDS.dispenser
  return KINDS.generic
}

const defaults = () => ({
  open: false,
  pick: null,
  aim: null,
  part: "",
  hovering: false,
  blockName: "",
  tableId: "",
  table: null,
  kind: null,
  stacks: [],
  error: "",
  note: "",
  tab: "loot",
  odds: null,
  oddsBusy: false,
  rolls: 0,
  pileTotal: 0,
  gui: null,
  guiTitle: "",
  item: null,
  fromFrame: false,
  dataRows: null,
  blurb: "",
  poolId: "",
  poolEntries: null,
  poolFallback: "",
  poolStack: [],
  compareSide: ""
})
const state = reactive(defaults())

let openSeq = 0 // stale async work from a previous open is discarded

const stripNs = s => typeof s === "string" ? s.replace(/^minecraft:/, "") : s

const spawnerEntity = nbt => nbt?.SpawnData?.entity?.id ?? nbt?.SpawnPotentials?.[0]?.data?.entity?.id ?? null

function dataRowsFor(name, p, nbt) {
  const rows = []
  function add(label, value, mono = false) {
    if (value === undefined || value === null || value === "") return
    rows.push({ label, value: String(value), mono })
  }
  if (name.endsWith("command_block")) {
    add("Type", name === "chain_command_block" ? "Chain" : name === "repeating_command_block" ? "Repeating" : "Impulse")
    add("Conditional", p.conditional === "true" ? "Yes" : "No")
    add("Behaviour", nbt?.auto ? "Always Active" : "Needs Redstone")
    rows.push({ label: "Command", value: nbt?.Command || "(empty)", mono: true, wide: true })
  } else if (name === "structure_block") {
    add("Mode", stripNs(nbt?.mode ?? p.mode ?? "").toUpperCase())
    add("Structure", stripNs(nbt?.name), true)
    if (nbt && [nbt.posX, nbt.posY, nbt.posZ].some(v => v)) add("Offset", `${nbt.posX ?? 0}, ${nbt.posY ?? 0}, ${nbt.posZ ?? 0}`, true)
    if (nbt && [nbt.sizeX, nbt.sizeY, nbt.sizeZ].some(v => v)) add("Size", `${nbt.sizeX ?? 0} × ${nbt.sizeY ?? 0} × ${nbt.sizeZ ?? 0}`, true)
    if (nbt?.rotation && nbt.rotation !== "NONE") add("Rotation", nbt.rotation)
    if (nbt?.mirror && nbt.mirror !== "NONE") add("Mirror", nbt.mirror)
    if (nbt?.integrity != null && nbt.integrity !== 1) {
      add("Integrity", nbt.integrity)
      add("Seed", nbt.seed)
    }
    add("Metadata", nbt?.metadata, true)
    if (nbt?.ignoreEntities != null) add("Entities", nbt.ignoreEntities ? "Ignored" : "Included")
  } else if (name === "jigsaw") {
    add("Name", stripNs(nbt?.name), true)
    add("Target", stripNs(nbt?.target), true)
    const fin = parseState(typeof nbt?.final_state === "string" ? nbt.final_state : "")
    rows.push({ label: "Turns into", value: stripNs(fin.id), mono: true, props: fin.properties, full: true, block: /(^|:)air$/.test(fin.id) ? null : fin.id })
    add("Joint", nbt?.joint)
    add("Orientation", p.orientation, true)
    if (nbt?.selection_priority) add("Selection priority", nbt.selection_priority)
    if (nbt?.placement_priority) add("Placement priority", nbt.placement_priority)
  } else if (name === "trial_spawner") {
    add("State", prettyName(p.trial_spawner_state ?? ""))
    if (p.ominous === "true") add("Ominous", "Yes")
    if (typeof nbt?.normal_config === "string") add("Config", stripNs(nbt.normal_config), true)
  } else if (/(^|_)spawner$/.test(name)) {
    const entity = spawnerEntity(nbt)
    if (entity) add("Entity", prettyName(stripNs(entity)))
    if (nbt?.MinSpawnDelay != null || nbt?.MaxSpawnDelay != null) {
      add("Spawn delay", `${nbt?.MinSpawnDelay ?? 200}–${nbt?.MaxSpawnDelay ?? 800} ticks`)
    }
    add("Spawn count", nbt?.SpawnCount)
    add("Spawn range", nbt?.SpawnRange)
    add("Activation range", nbt?.RequiredPlayerRange)
    add("Max nearby", nbt?.MaxNearbyEntities)
  }
  return rows
}

async function loadTrialRows(p, nbt) {
  const seq = openSeq
  const rows = []
  const add = (label, value, mono = false) => {
    if (value === undefined || value === null || value === "") return
    rows.push({ label, value: String(value), mono })
  }
  add("State", prettyName(p.trial_spawner_state ?? ""))
  if (p.ominous === "true") add("Ominous", "Yes")
  for (const [label, ref] of [["normal", nbt?.normal_config], ["ominous", nbt?.ominous_config]]) {
    const cfg = await readTrialSpawnerConfig(ref)
    if (!cfg) continue
    const ents = [...new Set((cfg.spawn_potentials ?? []).map(e => e?.data?.entity?.id).filter(Boolean))]
    if (ents.length) add(label === "normal" ? "Entity" : "Ominous entity", ents.map(e => prettyName(stripNs(e))).join(", "))
    if (label === "normal") {
      add("Total mobs", `${cfg.total_mobs ?? 6} (+${cfg.total_mobs_added_per_player ?? 2}/player)`)
      add("Simultaneous", `${cfg.simultaneous_mobs ?? 2} (+${cfg.simultaneous_mobs_added_per_player ?? 1}/player)`)
      add("Spawn interval", `${cfg.ticks_between_spawn ?? 40} ticks`)
      const loots = (cfg.loot_tables_to_eject ?? []).map(l => stripNs(l?.data ?? "")).filter(Boolean)
      if (loots.length) add("Reward loot", loots.join(", "), true)
    }
  }
  if (typeof nbt?.normal_config === "string") add("Config", stripNs(nbt.normal_config), true)
  if (seq !== openSeq) return
  state.dataRows = rows
}

let poolSeq = 0
async function loadPoolEntries(poolId) {
  const seq = ++poolSeq, oseq = openSeq
  state.poolId = stripNs(poolId)
  state.poolEntries = null
  state.poolFallback = ""
  try {
    const lib = await loadLibrary()
    const [ns, path] = poolId.includes(":") ? poolId.split(":") : ["minecraft", poolId]
    const buf = await lib.readFile(packs.assets.value, `data/${ns}/worldgen/template_pool/${path}.json`)
    if (!buf) return
    const json = JSON.parse(new TextDecoder().decode(buf))
    const out = []
    function collect(el, weight) {
      const type = stripNs(el?.element_type ?? "")
      if (type === "list_pool_element") {
        for (const c of el.elements ?? []) collect(c, weight)
      } else if (type === "feature_pool_element") {
        out.push({ label: "feature: " + stripNs(el.feature), placed: typeof el.feature === "string" ? el.feature : null, weight })
      } else if (typeof el?.location === "string") {
        out.push({ label: stripNs(el.location), rel: el.location.replace(":", "/"), weight })
      } else {
        out.push({ label: "(nothing)", weight })
      }
    }
    for (const e of json.elements ?? []) collect(e.element, e.weight ?? 1)
    const total = out.reduce((a, o) => a + o.weight, 0) || 1
    out.sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label))
    const features = useFeatures()
    for (const o of out) {
      if (!o.placed) continue
      const rel = await features.resolvePlacedRel(o.placed)
      if (rel && await features.readFeature(rel)) o.feature = rel
    }
    if (seq !== poolSeq || oseq !== openSeq || !state.open) return
    state.poolEntries = out.map(o => ({
      ...o,
      pct: o.weight / total * 100,
      clickable: (!!o.rel && structures.has(o.rel)) || !!o.feature
    }))
    const fb = stripNs(json.fallback ?? "")
    state.poolFallback = fb && fb !== "empty" ? fb : ""
  } catch {}
}

function openFallbackPool() {
  if (!state.poolFallback) return
  state.poolStack.push(state.poolId)
  loadPoolEntries(state.poolFallback)
}

function poolBack() {
  const prev = state.poolStack.pop()
  if (prev) loadPoolEntries(prev)
}

function jigsawBlurb(p, nbt) {
  const pool = stripNs(nbt?.pool ?? "")
  const target = stripNs(nbt?.target ?? "")
  const dir = (p.orientation ?? "").split("_")[0]
  const where = dir === "up" ? "on top of this block" : dir === "down" ? "underneath this block" : "beside this block"
  if (!pool || pool === "empty") {
    return "Places nothing itself: parent pieces attach here by its name."
  }
  const joint = dir === "up" || dir === "down"
    ? (nbt?.joint === "aligned" ? " The piece keeps its rotation." : " The piece can be randomly rotated.")
    : ""
  return `Places a random piece from the pool ${where}, joined at that piece's "${target}" jigsaw.${joint}`
}

// fields the game saves unconditionally at a spawn default identical for every
// mob (checked against decompiled save/read code); per-mob defaults stay visible
const NBT_ZERO_DEFAULTS = new Set([
  "HurtTime", "DeathTime", "HurtByTimestamp", "AbsorptionAmount", "FallFlying",
  "Invulnerable", "PortalCooldown", "fall_distance", "FallDistance",
  "InLove", "Age", "ForcedAge", "AgeLocked",
  "LeftHanded", "NoAI", "Leashed", "Sitting", "PlayerCreated",
  "Tame", "Bred", "EatingHaystack", "Temper", "Xp", "FoodLevel", "food_level",
  "Willing", "Riches", "CanBreakDoors", "TimeInOverworld", "Sheared",
  "ShowArms", "DisabledSlots", "Invisible", "Small", "NoBasePlate",
  "lastRestock", "LastRestock", "LastGossipDecay", "last_gossip_decay",
  "current_impulse_context_reset_grace_time"
])
// physics/session state that says nothing about a placed entity, any value
const NBT_NOISE = new Set(["OnGround", "PersistenceRequired", "Dimension", "CanPickUpLoot"])

// for hiding full-health mobs whose nbt carries no max_health attribute
const DEFAULT_MAX_HEALTH = {
  villager: 20, zombie_villager: 20, zombie: 20, husk: 20, drowned: 20,
  skeleton: 20, stray: 20, wither_skeleton: 20, bogged: 16, creeper: 20,
  spider: 16, cave_spider: 12, enderman: 40, witch: 26,
  piglin: 16, piglin_brute: 50, zombified_piglin: 20, hoglin: 40, zoglin: 40,
  pillager: 24, vindicator: 24, evoker: 24, illusioner: 32, ravager: 100,
  allay: 10, cat: 10, ocelot: 10, cow: 10, mooshroom: 10, pig: 10, sheep: 8,
  chicken: 4, goat: 10, camel: 32, sniffer: 14, frog: 10, axolotl: 14,
  armadillo: 12, bee: 10, iron_golem: 100, snow_golem: 4,
  squid: 10, glow_squid: 10, bat: 6, salmon: 3, cod: 3
}
const emptyObj = v => !!v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length
const vanillaDropChance = v => typeof v === "number" && Math.abs(v - 0.085) < 1e-6
const near = (a, b) => a === b || Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a), Math.abs(b))

// registry defaults no vanilla mob ever overrides (checked across every
// supplier in the decompiled source); unknown/modded ids always stay
const ATTR_REGISTRY_DEFAULTS = {
  armor_toughness: 0, max_absorption: 0, scale: 1, gravity: 0.08,
  entity_interaction_range: 3, oxygen_bonus: 0, burning_time: 1,
  explosion_knockback_resistance: 0, water_movement_efficiency: 0,
  movement_efficiency: 0, waypoint_transmit_range: 0, bounciness: 0,
  air_drag_modifier: 1, friction_modifier: 1, name_tag_distance: 64,
  below_name_distance: 10, spawn_reinforcements: 0
}

// old saves use generic.maxHealth-style names; normalise to current snake_case ids
function attrId(s) {
  s = stripNs(String(s ?? ""))
  s = s.slice(s.indexOf(".") + 1)
  return s.replace(/[A-Z]/g, c => "_" + c.toLowerCase())
}

function filterDefaultNbt(nbt) {
  const attrs = nbt.attributes ?? nbt.Attributes
  let maxHealth = null
  if (Array.isArray(attrs)) for (const a of attrs) {
    if (attrId(a?.id ?? a?.Name) === "max_health") maxHealth = a.base ?? a.Base ?? maxHealth
  }
  const out = {}
  for (const [k, v] of Object.entries(nbt)) {
    if (NBT_ZERO_DEFAULTS.has(k) && (v === 0 || v === false || v === 0n)) continue
    if (NBT_NOISE.has(k)) continue
    if (Array.isArray(v) && !v.length) continue
    if (k === "Fire" && v <= 0) continue
    if (k === "Air" && v === 300) continue
    if (k === "ConversionTime" && v < 0) continue
    if (k === "CollarColor" && v === 14) continue
    if (k === "Color" && v === 0 && stripNs(nbt.id ?? "") === "sheep") continue
    if ((k === "OwnerUUID" || k === "Owner") && v === "") continue
    if (k === "Health") {
      const max = maxHealth ?? DEFAULT_MAX_HEALTH[stripNs(nbt.id ?? "")]
      if (max != null && near(v, max)) continue
    }
    // at rest under gravity: zero, or the first-tick fall velocity every placed mob carries
    if (k === "Motion" && Array.isArray(v) && near(v[0], 0) && near(v[2], 0) && v[1] <= 0 && v[1] > -0.1) continue
    if ((k === "HandItems" || k === "ArmorItems") && Array.isArray(v) && v.every(emptyObj)) continue
    if ((k === "HandDropChances" || k === "ArmorDropChances") && Array.isArray(v) && v.every(vanillaDropChance)) continue
    if ((k === "body_armor_drop_chance" || k === "saddle_drop_chance") && vanillaDropChance(v)) continue
    if (k === "Brain" && Object.keys(v ?? {}).every(x => x === "memories" && emptyObj(v.memories))) continue
    if ((k === "attributes" || k === "Attributes") && Array.isArray(v)) {
      const kept = v.filter(a => {
        if ((a?.modifiers ?? a?.Modifiers ?? []).length) return true
        const def = ATTR_REGISTRY_DEFAULTS[attrId(a?.id ?? a?.Name)]
        const base = a?.base ?? a?.Base
        return def == null || base == null || !near(base, def)
      })
      if (kept.length) out[k] = kept
      continue
    }
    out[k] = v
  }
  return out
}

function openEntity(e, keepPair = false) {
  if (!keepPair) {
    comparePair = null
    state.compareSide = ""
  }
  const id = stripNs(e.nbt?.id ?? "entity")
  state.pick = null
  state.error = ""
  state.note = ""
  state.item = null
  state.fromFrame = false
  state.tab = ""
  state.blockName = prettyName(id)
  state.blurb = ""
  state.tableId = ""
  state.table = null
  state.stacks = []
  state.gui = null
  state.guiTitle = ""
  state.poolId = ""
  state.poolEntries = null
  state.poolFallback = ""
  state.poolStack = []
  if (/^(glow_)?item_frame$/.test(id) && e.nbt.Item?.id) {
    const it = e.nbt.Item
    state.fromFrame = true
    state.dataRows = null
    state.tab = "loot"
    state.odds = null
    state.oddsBusy = false
    state.rolls = 0
    state.pileTotal = 0
    state.kind = KINDS.hopper
    state.gui = KINDS.hopper
    state.guiTitle = state.blockName
    state.stacks = [nbtStack(it, 2)]
    openSeq++
    state.open = true
    return
  }
  const rows = [{ label: "Entity", value: id, mono: true }]
  if (e.pos) rows.push({ label: "Position", value: e.pos.map(v => +(+v).toFixed(3)).join(", "), mono: true })
  const yaw = e.nbt?.Rotation?.[0]
  if (yaw != null) rows.push({ label: "Rotation", value: `${Math.round(yaw)}°`, mono: true })
  const vd = e.nbt?.VillagerData
  if (vd?.profession) rows.push({ label: "Profession", value: prettyName(stripNs(vd.profession)) })
  if (vd?.type) rows.push({ label: "Variant", value: prettyName(stripNs(vd.type)) })
  const rest = filterDefaultNbt(e.nbt ?? {})
  for (const k of ["id", "Pos", "Rotation", "UUID"]) delete rest[k]
  if (Object.keys(rest).length) rows.push({ label: "NBT", tree: rest, wide: true })
  state.dataRows = rows
  openSeq++
  state.open = true
}

function openEntityMarker(m, keepPair = false) {
  const stack = m.stack ?? []
  if (stack.length <= 1) return openEntity(stack[0] ?? m.e, keepPair)
  if (!keepPair) {
    comparePair = null
    state.compareSide = ""
  }
  state.error = ""
  state.note = ""
  state.blockName = "Overlapping entities"
  state.tableId = ""
  state.tab = ""
  state.dataRows = null
  state.blurb = ""
  state.table = null
  state.stacks = []
  state.gui = null
  state.guiTitle = ""
  state.poolId = ""
  state.poolEntries = null
  state.poolFallback = ""
  state.poolStack = []
  state.item = null
  state.fromFrame = false
  state.pick = stack.map(e => ({ e, label: prettyName(stripNs(e.nbt?.id ?? "entity")) }))
  openSeq++
  state.open = true
}

function openItem(stack) {
  state.item = stack
}

function itemBack() {
  state.item = null
}

// a double chest shares one lid across its two halves, so both blocks pose
const CW = { north: "east", east: "south", south: "west", west: "north" }
const SIDE_VEC = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] }
let openLids = []
function poseLids(block, entry, on) {
  const positions = [block.pos]
  const t = entry?.properties?.type
  if ((t === "left" || t === "right") && entry?.properties?.facing) {
    let dir = CW[entry.properties.facing] ?? "east"
    if (t === "right") dir = CW[CW[dir]]
    const v = SIDE_VEC[dir]
    positions.push([block.pos[0] + v[0], block.pos[1], block.pos[2] + v[1]])
  }
  const books = useBooks()
  for (const pos of positions) {
    books.setLid(pos, on)
    if (streamApi.state.session) streamApi.provider.setLid(pos, on)
  }
  openLids = on ? positions : []
}

// in game the type "right" half of a double chest provides the first 27 slots
function chestPartner(block, entry) {
  const p = entry?.properties ?? {}
  if ((p.type !== "left" && p.type !== "right") || !p.facing) return null
  let dir = CW[p.facing] ?? "east"
  if (p.type === "right") dir = CW[CW[dir]]
  const v = SIDE_VEC[dir]
  const pos = [block.pos[0] + v[0], block.pos[1], block.pos[2] + v[1]]
  let e = null, nbt = null
  if (streamApi.state.session) {
    const h = streamApi.provider.blockEntryAt(pos[0] * 16, pos[1] * 16, pos[2] * 16)
    if (h?.cell?.entry) {
      e = { id: h.cell.entry.id, properties: h.cell.entry.properties }
      nbt = h.cell.entry.nbt
    }
  } else if (buildApi.getRoot()) {
    const r = buildApi.getRoot().position
    const b = buildApi.blockEntryAt(r.x + pos[0] * 16, r.y + pos[1] * 16, r.z + pos[2] * 16)
    if (b) {
      e = buildApi.current.value?.palette[b.state]
      nbt = b.nbt
    }
  }
  if (!e?.id || stripNs(e.id) !== stripNs(entry.id)) return null
  if (e.properties?.type !== (p.type === "left" ? "right" : "left")) return null
  return { nbt }
}

let comparePair = null

async function openCompare(left, right) {
  comparePair = { left: { block: left }, right: { block: right } }
  state.compareSide = "after"
  await open(right, true)
}

function openCompareEntity(left, right) {
  comparePair = { left: { entity: left }, right: { entity: right } }
  state.compareSide = "after"
  openEntity(right, true)
}

async function setCompareSide(side) {
  if (!comparePair || side === state.compareSide) return
  state.compareSide = side
  const tab = state.tab
  await openSide(side === "before" ? comparePair.left : comparePair.right, true)
  // mirrors ContainerModal's TABS computed
  const tabs = state.dataRows || state.item ? [] : state.table ? ["loot", "list", "odds", "rules"] : state.stacks.length ? ["loot", "list"] : []
  if (tab && tab !== state.tab && tabs.includes(tab)) setTab(tab)
}

function openSide(s, keepPair) {
  if (s.marker) openEntityMarker(s.marker, keepPair)
  else if (s.entity) openEntity(s.entity, keepPair)
  else open(s.block, keepPair)
}

// a direct click in compare mode pairs with whatever inspectable thing holds
// the same cell on the other side, block or entity, so the tabs can flip
// between modal kinds
function counterpartFor(clicked, leftSide) {
  const struct = leftSide ? buildApi.current.value : comparePick?.leftStructure?.()
  if (!struct) return null
  const pos = clicked.block ? clicked.block.pos : (clicked.entity ?? clicked.marker.stack?.[0] ?? clicked.marker.e).pos
  const cell = [Math.floor(pos[0]), Math.floor(pos[1] + (clicked.block ? 0 : 0.5)), Math.floor(pos[2])]
  let block = null
  for (const b of struct.blocks ?? []) {
    if (b.pos[0] !== cell[0] || b.pos[1] !== cell[1] || b.pos[2] !== cell[2]) continue
    const entry = struct.palette?.[b.state]
    if (entry?.id && isInspectable(entry.id)) block = { ...b, entry }
    break
  }
  const ents = []
  for (const en of struct.entities ?? []) {
    const p = en.pos ?? []
    if (Math.floor(p[0]) === cell[0] && Math.floor(p[1] + 0.5) === cell[1] && Math.floor(p[2]) === cell[2]) ents.push(en)
  }
  const entSide = ents.length > 1 ? { marker: { stack: ents } } : ents.length ? { entity: ents[0] } : null
  if (clicked.block) return block ? { block } : entSide
  return entSide ?? (block ? { block } : null)
}

function openPicked(u, leftSide) {
  const stack = u.marker?.stack ?? []
  const clicked = u.marker
    ? (stack.length > 1 ? { marker: u.marker } : { entity: stack[0] ?? u.marker.e })
    : { block: u.block }
  const other = counterpartFor(clicked, leftSide)
  if (!other) return openSide(clicked, false)
  comparePair = leftSide ? { left: clicked, right: other } : { left: other, right: clicked }
  state.compareSide = leftSide ? "before" : "after"
  openSide(clicked, true)
}

async function open(block, keepPair = false) {
  if (!keepPair) {
    comparePair = null
    state.compareSide = ""
  }
  const entry = block.entry ?? buildApi.current.value?.palette[block.state]
  const name = entry?.id ?? "minecraft:chest"
  poseLids(block, entry, true)
  state.pick = null
  state.error = ""
  state.note = ""
  state.item = null
  state.fromFrame = false
  state.blockName = prettyName(name)
  state.kind = kindOf(name)
  state.dataRows = null
  state.blurb = ""
  state.poolId = ""
  state.poolEntries = null
  state.poolFallback = ""
  state.poolStack = []
  const bare = stripNs(name)
  if (/(^|_)(command_block|structure_block|jigsaw|spawner)$/.test(bare)) {
    state.tab = ""
    state.tableId = ""
    state.table = null
    state.stacks = []
    state.gui = null
    state.guiTitle = ""
    state.dataRows = dataRowsFor(bare, entry?.properties ?? {}, block.nbt)
    if (bare === "jigsaw") state.blurb = jigsawBlurb(entry?.properties ?? {}, block.nbt)
    openSeq++
    state.open = true
    if (bare === "jigsaw" && block.nbt?.pool && stripNs(block.nbt.pool) !== "empty") loadPoolEntries(block.nbt.pool)
    if (bare === "trial_spawner") loadTrialRows(entry?.properties ?? {}, block.nbt)
    return
  }
  if (bare === "decorated_pot") {
    const books = useBooks()
    books.wobble(block.pos)
    if (streamApi.state.session) streamApi.provider.wobble(block.pos)
    if (!block.nbt?.LootTable) {
      const it = block.nbt?.item
      state.tab = "loot"
      state.tableId = ""
      state.table = null
      state.odds = null
      state.oddsBusy = false
      state.rolls = 0
      state.pileTotal = 0
      state.gui = state.kind
      state.guiTitle = state.blockName
      state.stacks = it?.id ? [nbtStack(it, 2)] : []
      if (!it?.id) state.note = "This pot is empty."
      openSeq++
      state.open = true
      return
    }
  }
  if (bare === "lectern") {
    const it = block.nbt?.Book
    state.tab = "loot"
    state.tableId = ""
    state.table = null
    state.odds = null
    state.oddsBusy = false
    state.rolls = 0
    state.pileTotal = 0
    state.kind = KINDS.hopper
    state.gui = KINDS.hopper
    state.guiTitle = state.blockName
    state.stacks = it?.id ? [nbtStack(it, 2)] : []
    if (!it?.id) state.note = "This lectern holds no book."
    openSeq++
    state.open = true
    return
  }
  const partner = /chest$/.test(bare) ? chestPartner(block, entry) : null
  const parts = partner
    ? (entry.properties.type === "right"
        ? [{ nbt: block.nbt, off: 0 }, { nbt: partner.nbt, off: 27 }]
        : [{ nbt: partner.nbt, off: 0 }, { nbt: block.nbt, off: 27 }])
    : [{ nbt: block.nbt, off: 0 }]
  const kind = partner ? { ...KINDS.generic, rows: 6 } : kindOf(name)
  const cap = partner ? 27 : capacityOf(bare)
  state.kind = kind
  state.tableId = [...new Set(parts.map(p => stripNs(p.nbt?.LootTable ?? "")).filter(Boolean))].join(" + ")
  state.table = null
  state.stacks = []
  state.tab = "loot"
  state.odds = null
  state.oddsBusy = false
  state.rolls = 0
  state.pileTotal = 0
  state.gui = kind
  state.guiTitle = state.blockName
  pile = []
  lootParts = []
  fixedStacks = []
  const seq = ++openSeq
  state.open = true
  try {
    const shelf = /(^|_)shelf$/.test(bare)
    const usedRows = Math.ceil(cap / kind.cols)
    const pad = partner
      ? 0
      : Math.floor((kind.rows - usedRows) / 2) * kind.cols + (usedRows === 1 ? Math.floor((kind.cols - cap) / 2) : 0)
    for (const part of parts) {
      if (part.nbt?.LootTable) {
        const table = await readLootTable(part.nbt.LootTable)
        if (seq !== openSeq) return
        if (!table) {
          state.error = "loot table not found: " + stripNs(part.nbt.LootTable)
          return
        }
        lootParts.push({ table, off: part.off, cap, pad })
      } else if (Array.isArray(part.nbt?.Items)) {
        for (const it of part.nbt.Items) {
          if (!it?.id) continue
          fixedStacks.push(nbtStack(it, part.off + pad + Math.min(cap - 1, Math.max(0, it.Slot ?? 0))))
        }
      }
    }
    state.table = lootParts[0]?.table ?? null
    if (lootParts.length) {
      await reroll()
    } else if (fixedStacks.length) {
      state.stacks = fixedStacks
      state.note = "Fixed contents stored in the block."
    } else if (shelf) {
      state.note = "This shelf is empty."
    } else {
      state.note = "This container has no loot table."
    }
  } catch (err) {
    state.error = String(err)
  }
}

async function ensureOdds() {
  if (!lootParts.length || state.odds || state.oddsBusy) return
  const seq = openSeq
  state.oddsBusy = true
  try {
    const odds = await sampleTable(lootParts.map(p => p.table))
    if (seq === openSeq) state.odds = odds
  } finally {
    if (seq === openSeq) state.oddsBusy = false
  }
}

function setTab(tab) {
  state.tab = tab
  if (tab === "odds") ensureOdds()
}

let pile = []
let lootParts = []
let fixedStacks = []

function mergeInto(arr, loot) {
  for (const s of loot) {
    const k = stackKey(s)
    const ex = arr.find(t => t.key === k)
    if (ex) ex.count += s.count
    else arr.push({ key: k, id: s.id, components: s.components, count: s.count })
  }
  return arr
}

const mergeRoll = loot => mergeInto(pile, loot)

// single rolls scatter into random slots like the game fills a chest
function display(scatter = false) {
  state.pileTotal = pile.reduce((a, s) => a + s.count, 0)
  const only = lootParts.length === 1 ? lootParts[0] : null
  const ownCap = only ? only.cap : capOf(state.kind)
  const base = only ? only.off + only.pad : 0
  if (scatter && pile.length <= ownCap) {
    state.gui = state.kind
    state.guiTitle = state.blockName
    const slots = Array.from(Array(ownCap).keys())
    for (let i = slots.length - 1; i > 0; i--) {
      const j = Math.random() * (i + 1) | 0
      ;[slots[i], slots[j]] = [slots[j], slots[i]]
    }
    state.stacks = pile.map((s, i) => ({ id: s.id, components: s.components, count: s.count, slot: base + slots[i] }))
  } else {
    state.gui = { ...KINDS.generic, rows: Math.max(3, Math.ceil(pile.length / KINDS.generic.cols)) }
    state.guiTitle = state.blockName
    const sorted = Array.from(pile).sort((a, b) => b.count - a.count || prettyName(a.id).localeCompare(prettyName(b.id)))
    state.stacks = sorted.map((s, i) => ({ id: s.id, components: s.components, count: s.count, slot: i }))
  }
}

async function reroll() {
  if (!lootParts.length || !state.kind) return
  const seq = openSeq
  pile = []
  const rolled = []
  for (const p of lootParts) {
    const loot = await rollLoot(p.table)
    if (seq !== openSeq || !state.open) return
    rolled.push({ p, merged: mergeInto([], loot) })
    mergeRoll(loot)
  }
  state.rolls = 1
  if (rolled.every(r => r.merged.length <= r.p.cap)) {
    state.pileTotal = pile.reduce((a, s) => a + s.count, 0)
    state.gui = state.kind
    state.guiTitle = state.blockName
    // each part scatters within its own slot region, like the game fills each half
    const stacks = Array.from(fixedStacks)
    for (const r of rolled) {
      const slots = Array.from(Array(r.p.cap).keys())
      for (let i = slots.length - 1; i > 0; i--) {
        const j = Math.random() * (i + 1) | 0
        ;[slots[i], slots[j]] = [slots[j], slots[i]]
      }
      r.merged.forEach((s, i) => stacks.push({ id: s.id, components: s.components, count: s.count, slot: r.p.off + r.p.pad + slots[i] }))
    }
    state.stacks = stacks
  } else display()
}

async function addRoll(n = 1) {
  if (!lootParts.length || !state.kind) return
  const seq = openSeq
  for (let i = 0; i < n; i++) {
    for (const p of lootParts) {
      const loot = await rollLoot(p.table)
      if (seq !== openSeq || !state.open) return
      mergeRoll(loot)
    }
    state.rolls++
  }
  display()
}

function close() {
  state.open = false
  state.pick = null
  state.item = null
  comparePair = null
  state.compareSide = ""
  const books = useBooks()
  for (const pos of openLids) {
    books.setLid(pos, false)
    if (streamApi.state.session) streamApi.provider.setLid(pos, false)
  }
  openLids = []
  refreshHover()
}

let lastX = -1, lastY = -1, pickCanvas = null
let refreshFrame = 0, moveFrame = 0
function refreshHover() {
  cancelAnimationFrame(refreshFrame)
  refreshFrame = requestAnimationFrame(() => {
    if (!pickCanvas || state.open) return
    if (document.elementFromPoint(lastX, lastY) !== pickCanvas) return
    hoverCheck({ clientX: lastX, clientY: lastY, buttons: 0 }, pickCanvas)
  })
}

// grid march instead of a triangle raycast: scanning every merged triangle per event stutters on huge scenes
const _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2()
let downX = 0, downY = 0, downT = 0, downId = null
let hover = null

function screenRay(e, canvas) {
  const r = canvas.getBoundingClientRect()
  _ndc.set((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height * 2 - 1))
  _ray.setFromCamera(_ndc, sceneApi.camera)
  return _ray.ray
}

// registered by useCompare (which imports this module, never the reverse):
// in a split, the half under the cursor is the one being asked about
let comparePick = null
const setComparePick = p => { comparePick = p }

function compareSideLeft(e, canvas) {
  const cmp = comparePick?.state
  if (!cmp?.on) return false
  if (cmp.view === "before") return true
  if (cmp.view === "after") return false
  const r = canvas.getBoundingClientRect()
  return (e.clientX - r.left) / r.width < cmp.split
}

function underRay(e, canvas) {
  const { origin: o, direction: d } = screenRay(e, canvas)
  if (streamApi.state.session) return streamApi.provider.pick(o.x, o.y, o.z, d.x, d.y, d.z)
  if (compareSideLeft(e, canvas)) return comparePick.leftRayHit(o.x, o.y, o.z, d.x, d.y, d.z)
  if (!buildApi.getRoot()) return null
  return buildApi.rayHit(o.x, o.y, o.z, d.x, d.y, d.z, 4000)
}

function ringBellUnder(e, canvas) {
  const { origin: o, direction: d } = screenRay(e, canvas)
  if (streamApi.state.session) streamApi.provider.ringBell(o.x, o.y, o.z, d.x, d.y, d.z)
  else if (buildApi.getRoot()) buildApi.ringBell(o.x, o.y, o.z, d.x, d.y, d.z)
}

function inspectableUnder(e, canvas) {
  const h = underRay(e, canvas)
  if (h?.entity) return { marker: h.entity }
  return h?.container ? { block: h.container } : null
}

function aimFor(h) {
  if (h?.entity) {
    const stack = h.entity.stack ?? []
    const name = stack.length > 1 ? `${stack.length} entities` : stripNs(stack[0]?.nbt?.id ?? "entity")
    return { name, props: null }
  }
  const b = h?.door?.b ?? h?.container ?? h?.block
  if (!b) return null
  const e = b.entry ?? buildApi.current.value?.palette[b.state]
  if (!e?.id) return null
  return { name: stripNs(e.id), props: e.properties ?? null }
}

function partFor(h, e, canvas) {
  const parts = buildApi.current.value?.__parts?.filter(p => p.name)
  if (!(parts?.length > 1)) return ""
  const b = h?.door?.b ?? h?.container ?? h?.block
  if (b?.pos) {
    const p = parts.find(p => b.pos.every((v, a) => v >= p.off[a] && v < p.off[a] + p.size[a]))
    if (p) return p.path ?? p.name
  }
  const { origin: o, direction: d } = screenRay(e, canvas)
  if (!d.y) return ""
  let name = "", nearest = Infinity
  for (const r of sceneApi.getGridRects()) {
    const t = (r.y - o.y) / d.y
    if (!r.label || t <= 0 || t >= nearest) continue
    const x = o.x + d.x * t, z = o.z + d.z * t
    if (x < r.x0 || x > r.x1 || z < r.z0 || z > r.z1) continue
    name = r.label
    nearest = t
  }
  const p = parts.find(p => p.name === name)
  return p?.path ?? name
}

function clearHover(canvas) {
  hover?.hide()
  state.aim = null
  state.part = ""
  state.hovering = false
  if (!useSlicers().busy()) canvas.style.cursor = ""
}

// orbit controls only disable while walk mode holds the camera, so this stands
// in for "walking or suspended" without importing useWalk (import cycle)
const walking = () => sceneApi.controls?.enabled === false

function hoverCheck(e, canvas) {
  if (document.pointerLockElement || state.open || e.buttons || useSlicers().busy() || walking()) return clearHover(canvas)
  const h = underRay(e, canvas)
  state.aim = aimFor(h)
  state.part = partFor(h, e, canvas)
  const u = h?.entity ? { marker: h.entity } : h?.container ? { block: h.container } : null
  const box = u?.marker ? buildApi.boxForEntity(u.marker) : u?.block ? (h.box ?? buildApi.boxForBlock(u.block)) : null
  state.hovering = !!box
  if (box) {
    hover ??= sceneApi.makeHighlight()
    hover.show(box)
    canvas.style.cursor = "pointer"
  } else {
    hover?.hide()
    if (!useSlicers().busy()) canvas.style.cursor = ""
  }
}

function initPicking(canvas) {
  const signal = sessionSignal()
  pickCanvas = canvas
  addEventListener("pointermove", e => {
    lastX = e.clientX
    lastY = e.clientY
  }, { signal })
  canvas.addEventListener("contextmenu", e => e.preventDefault(), { signal })
  canvas.addEventListener("pointerdown", e => {
    downX = e.clientX
    downY = e.clientY
    downT = performance.now()
    downId = e.pointerId
  }, { signal })
  canvas.addEventListener("pointerup", e => {
    const pressed = downId === e.pointerId
    downId = null
    if (!pressed) return
    if (document.pointerLockElement || e.button !== 0 || useSlicers().busy() || walking()) return
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 4 || performance.now() - downT > 400) return
    if (state.open) return
    const u = inspectableUnder(e, canvas)
    if (u) {
      clearHover(canvas)
      if (comparePick?.state?.on) openPicked(u, compareSideLeft(e, canvas))
      else u.marker ? openEntityMarker(u.marker) : open(u.block)
    } else ringBellUnder(e, canvas)
  }, { signal })
  let pending = null
  canvas.addEventListener("pointermove", e => {
    if (pending) { pending = e; return }
    pending = e
    moveFrame = requestAnimationFrame(() => {
      const ev = pending
      pending = null
      hoverCheck(ev, canvas)
    })
  }, { signal })
  canvas.addEventListener("pointerleave", () => clearHover(canvas), { signal })
}

export function useContainer() {
  return { state: readonly(state), open, openCompare, openCompareEntity, setCompareSide, openEntity, openEntityMarker, openItem, itemBack, close, reroll, addRoll, setTab, ensureOdds, openFallbackPool, poolBack, initPicking, refreshHover, setComparePick }
}

onSession(() => {
  Object.assign(state, defaults())
  comparePair = null
  openLids = []
  pile = []
  lootParts = []
  fixedStacks = []
  lastX = -1
  lastY = -1
  downX = downY = downT = 0
  downId = null
  return () => {
    cancelAnimationFrame(refreshFrame)
    cancelAnimationFrame(moveFrame)
    refreshFrame = moveFrame = 0
    openSeq++
    poolSeq++
    pickCanvas = null
    hover?.hide()
  }
})
