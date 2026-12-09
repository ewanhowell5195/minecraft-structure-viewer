import { JIGSAW, REAL_AIR, STRUCT_VOID, mirrorPos, mirrorState, parseState, rotPos, rotateState } from "./transforms.js"

// later pieces win a cell. ow maps MC's per-piece BlockIgnoreProcessor: template
// air CARVES earlier blocks (jigsaw never; igloo/mansion always; end city per-piece)
const SB = /(^|:)structure_block$/

// continuous positions: cell [x, x+1) rotated 90 lands at [-x-1, -x), hence 1 - x
function rotPosF([x, y, z], k) {
  switch (k & 3) {
    case 1: return [1 - z, y, x]
    case 2: return [1 - x, y, 1 - z]
    case 3: return [z, y, 1 - x]
    default: return [x, y, z]
  }
}

function mirrorPosF([x, y, z], mir) {
  if (mir === "lr") return [x, y, 1 - z]
  if (mir === "fb") return [1 - x, y, z]
  return [x, y, z]
}

export function combine(pieces) {
  const entities = []
  for (const piece of pieces) {
    const { struct, rot = 0, off = [0, 0, 0], mir = null } = piece
    for (const e of struct.entities ?? []) {
      const p = rotPosF(mirrorPosF(e.pos, mir), rot)
      const nbt = structuredClone(e.nbt)
      if (Array.isArray(nbt?.Rotation)) {
        let yaw = Number(nbt.Rotation[0]) || 0
        if (mir === "lr") yaw = 180 - yaw
        if (mir === "fb") yaw = -yaw
        nbt.Rotation[0] = yaw + rot * 90
      }
      if (Array.isArray(nbt?.Motion)) nbt.Motion = rotPos(mirrorPos(nbt.Motion.map(Number), mir), rot)
      entities.push({ pos: [p[0] + off[0], p[1] + off[1], p[2] + off[2]], nbt })
    }
  }

  const cells = new Map()
  const boxes = []
  const air = new Set(), implicit = new Set()
  for (const piece of pieces) {
    const { struct, rot = 0, off = [0, 0, 0], mir = null, ow = false, keepJigsaws = false } = piece
    const [px, py, pz] = struct.size ?? []
    const seen = px > 0 && py > 0 && pz > 0 && !piece.feature ? new Uint8Array(px * py * pz) : null
    if (seen) {
      const blo = [Infinity, Infinity, Infinity], bhi = [-Infinity, -Infinity, -Infinity]
      for (let cx = 0; cx < 2; cx++) for (let cy = 0; cy < 2; cy++) for (let cz = 0; cz < 2; cz++) {
        const c = rotPos(mirrorPos([cx * (px - 1), cy * (py - 1), cz * (pz - 1)], mir), rot)
        for (let a = 0; a < 3; a++) {
          const v = c[a] + off[a]
          if (v < blo[a]) blo[a] = v
          if (v > bhi[a]) bhi[a] = v
        }
      }
      boxes.push({ lo: blo, hi: bhi })
    }
    for (const b of struct.blocks) {
      const e = struct.palette[b.state]
      if (!e?.id) continue
      if (seen) seen[(b.pos[2] * py + b.pos[1]) * px + b.pos[0]] = 1
      const p = rotPos(mirrorPos(b.pos, mir), rot)
      const key = (p[0] + off[0]) + "," + (p[1] + off[1]) + "," + (p[2] + off[2])
      // a void leaves whatever is already there, so it only fills an empty cell
      if (STRUCT_VOID.test(e.id)) {
        if (!cells.has(key)) cells.set(key, { id: e.id, properties: e.properties })
        continue
      }
      if (REAL_AIR.test(e.id)) {
        air.add(key)
        implicit.delete(key)
        if (ow) cells.delete(key)
        continue
      }
      if (SB.test(e.id)) {
        // DATA markers survive assembly; __rot keeps the piece rotation for facing-sensitive markers
        if (b.nbt?.mode !== "DATA") continue
        const nbt = rot ? { ...b.nbt, __rot: rot & 3 } : b.nbt
        cells.set(key, { id: e.id, properties: e.properties, nbt })
        continue
      }
      if (JIGSAW.test(e.id)) {
        // vanilla swaps in final_state only once a jigsaw has been processed
        if (!keepJigsaws) {
          const fs = parseState(typeof b.nbt?.final_state === "string" ? b.nbt.final_state : "")
          if (REAL_AIR.test(fs.id)) continue
          cells.set(key, { id: fs.id, properties: rotateState(mirrorState(fs.properties, mir), rot) })
          continue
        }
      }
      cells.set(key, { id: e.id, properties: rotateState(mirrorState(e.properties, mir), rot), nbt: b.nbt })
    }
    if (!seen) continue
    for (let k = 0; k < seen.length; k++) {
      if (seen[k]) continue
      const p = rotPos(mirrorPos([k % px, Math.floor(k / px) % py, Math.floor(k / (px * py))], mir), rot)
      const key = (p[0] + off[0]) + "," + (p[1] + off[1]) + "," + (p[2] + off[2])
      if (!cells.has(key) && !air.has(key)) implicit.add(key)
    }
  }

  if (!cells.size) return { size: [1, 1, 1], palette: [{ id: "minecraft:air" }], blocks: [{ state: 0, pos: [0, 0, 0] }], entities, anchor: [0, 0, 0], __parts: [], __voids: new Int32Array(0) }

  // anchor = where the start piece's local origin lands (kept visually fixed across levels)
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  const parsed = []
  for (const [key, e] of cells) {
    const pos = key.split(",").map(Number)
    parsed.push([pos, e])
    for (let i = 0; i < 3; i++) {
      lo[i] = Math.min(lo[i], pos[i])
      hi[i] = Math.max(hi[i], pos[i])
    }
  }
  const palette = [], palIdx = new Map(), blocks = []
  for (const [pos, e] of parsed) {
    const pk = e.id + "|" + JSON.stringify(e.properties ?? null)
    let idx = palIdx.get(pk)
    if (idx === undefined) {
      idx = palette.length
      palette.push(e.properties ? { id: e.id, properties: e.properties } : { id: e.id })
      palIdx.set(pk, idx)
    }
    const block = { state: idx, pos: [pos[0] - lo[0], pos[1] - lo[1], pos[2] - lo[2]] }
    if (e.nbt) block.nbt = e.nbt
    blocks.push(block)
  }
  for (const e of entities) {
    e.pos = [e.pos[0] - lo[0], e.pos[1] - lo[1], e.pos[2] - lo[2]]
  }
  return {
    size: [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1],
    palette, blocks, entities,
    anchor: [-lo[0], -lo[1], -lo[2]],
    __parts: boxes.map(b => ({
      off: [b.lo[0] - lo[0], b.lo[1] - lo[1], b.lo[2] - lo[2]],
      size: [b.hi[0] - b.lo[0] + 1, b.hi[1] - b.lo[1] + 1, b.hi[2] - b.lo[2] + 1],
      grid: false
    })),
    __voids: Int32Array.from(Array.from(implicit).filter(k => !cells.has(k)).flatMap(k => k.split(",").map((v, i) => Number(v) - lo[i])))
  }
}
