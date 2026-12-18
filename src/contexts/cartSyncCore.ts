export const MAX_CART_LINES = 200
export const MAX_WISHLIST_IDS = 500
export const MAX_CART_TOMBSTONES = 400
export const MAX_WISH_TOMBSTONES = 1000

export interface Line {
  productId: string
  qty: number
}

export type OpRejectionReason =
  | 'invalid-op'
  | 'limit-reached'
  | 'tombstone-limit-reached'

export interface CartPushOptions {
  base?: readonly Line[]
  maxLines?: number
  maxTombstones?: number
}

export interface WishPushOptions {
  base?: readonly string[]
  maxIds?: number
  maxTombstones?: number
}

export interface CartPushResult {
  log: CartStateLog
  accepted: boolean
  reason?: OpRejectionReason
}

export interface WishPushResult {
  log: WishStateLog
  accepted: boolean
  reason?: OpRejectionReason
}

export interface CartApplyMetaResult {
  lines: Line[]
  truncatedCount: number
  droppedIds: string[]
}

export interface WishApplyMetaResult {
  ids: string[]
  truncatedCount: number
  droppedIds: string[]
}

export interface CartMergeResult {
  log: CartStateLog
  accepted: boolean
  droppedCount: number
}

export interface WishMergeResult {
  log: WishStateLog
  accepted: boolean
  droppedCount: number
}

export type CartOp =
  | { type: 'add'; productId: string; delta?: number }
  | { type: 'setQty'; productId: string; qty: number }
  | { type: 'remove'; productId: string }
  | { type: 'clear' }

export type CartLogEntry =
  | { productId: string; mode: 'relativeAdd'; delta: number }
  | { productId: string; mode: 'absoluteQty'; qty: number }

export interface CartStateLog {
  hasClear: boolean
  entries: CartLogEntry[]
}

export type WishOp =
  | { type: 'add'; productId: string }
  | { type: 'remove'; productId: string }
  | { type: 'clear' }

export interface WishLogEntry {
  productId: string
  action: 'add' | 'remove'
}

export interface WishStateLog {
  hasClear: boolean
  entries: WishLogEntry[]
}

function cleanProductId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeMaxLimit(limit: number, ceiling: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return ceiling
  return Math.min(ceiling, Math.max(0, Math.floor(limit)))
}

function normalizeTombstoneLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || typeof limit !== 'number' || !Number.isFinite(limit)) {
    return fallback
  }
  return Math.max(0, Math.floor(limit))
}

/** Creates an empty compacted cart operation log. */
export function createEmptyCartLog(): CartStateLog {
  return { hasClear: false, entries: [] }
}

/** Creates an empty compacted wishlist operation log. */
export function createEmptyWishLog(): WishStateLog {
  return { hasClear: false, entries: [] }
}

/** Returns true if the cart operation log contains a clear or any item operations. */
export function hasPendingCartOps(log: CartStateLog): boolean {
  return log.hasClear || log.entries.length > 0
}

/** Returns true if the wishlist operation log contains a clear or any item operations. */
export function hasPendingWishOps(log: WishStateLog): boolean {
  return log.hasClear || log.entries.length > 0
}

/** Clamps cart lines to the Firestore rule maximum without mutating the input array. */
export function clampLines(lines: readonly Line[], maxLines = MAX_CART_LINES): Line[] {
  const cap = normalizeMaxLimit(maxLines, MAX_CART_LINES)
  return lines.slice(0, cap).map(item => ({ productId: item.productId, qty: item.qty }))
}

/** Clamps wishlist IDs to the Firestore rule maximum without mutating the input array. */
export function clampWishlist(ids: readonly string[], maxIds = MAX_WISHLIST_IDS): string[] {
  const cap = normalizeMaxLimit(maxIds, MAX_WISHLIST_IDS)
  return ids.slice(0, cap)
}

function normalizeLinesInternal(raw: unknown, cap?: number): Line[] {
  if (!Array.isArray(raw)) return []
  if (cap !== undefined && cap <= 0) return []

  const byProduct = new Map<string, number>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const productId = cleanProductId((item as { productId?: unknown }).productId)
    const rawQty = (item as { qty?: unknown }).qty
    if (!productId) continue
    if (typeof rawQty !== 'number' || !Number.isFinite(rawQty)) continue
    const qty = Math.floor(rawQty)
    if (qty < 1) continue
    byProduct.set(productId, (byProduct.get(productId) ?? 0) + qty)
  }

  const normalized = Array.from(byProduct.entries()).map(([productId, qty]) => ({ productId, qty }))
  return cap === undefined ? normalized : normalized.slice(0, cap)
}

function normalizeWishlistInternal(raw: unknown, cap?: number): string[] {
  if (!Array.isArray(raw)) return []
  if (cap !== undefined && cap <= 0) return []

  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const id = cleanProductId(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (cap !== undefined && out.length >= cap) break
  }
  return out
}

/** Normalizes untrusted cart line payloads into deduplicated positive integer lines within rule limits. */
export function normalizeLines(raw: unknown, maxLines = MAX_CART_LINES): Line[] {
  const cap = normalizeMaxLimit(maxLines, MAX_CART_LINES)
  return normalizeLinesInternal(raw, cap)
}

/** Normalizes untrusted wishlist ID lists into deduplicated trimmed strings within rule limits. */
export function normalizeWishlist(raw: unknown, maxIds = MAX_WISHLIST_IDS): string[] {
  const cap = normalizeMaxLimit(maxIds, MAX_WISHLIST_IDS)
  return normalizeWishlistInternal(raw, cap)
}

/** Serializes normalized cart lines deterministically for equality comparisons. */
export function serializeLines(items: readonly Line[]): string {
  return JSON.stringify(items.map(item => ({ productId: item.productId, qty: item.qty })))
}

/** Serializes normalized wishlist IDs deterministically for equality comparisons. */
export function serializeWishlist(items: readonly string[]): string {
  return JSON.stringify(items)
}

/** Merges remote and local guest cart lines without double-counting and reports rule-limit overflow. */
export function mergeLinesWithMeta(
  remote: readonly Line[],
  local: readonly Line[],
  maxLines = MAX_CART_LINES
): CartApplyMetaResult {
  const cap = normalizeMaxLimit(maxLines, MAX_CART_LINES)
  const cleanRemote = normalizeLinesInternal(remote)
  const cleanLocal = normalizeLinesInternal(local)

  const remoteIds = new Set(cleanRemote.map(item => item.productId))
  const merged =
    cleanLocal.length === 0
      ? cleanRemote
      : [...cleanRemote, ...cleanLocal.filter(item => !remoteIds.has(item.productId))]

  const lines = clampLines(merged, cap)
  const dropped = merged.slice(lines.length)
  return {
    lines,
    truncatedCount: dropped.length,
    droppedIds: dropped.map(item => item.productId),
  }
}

/** Merges remote and local guest cart lines without double-counting overlapping product IDs. */
export function mergeLines(
  remote: readonly Line[],
  local: readonly Line[],
  maxLines = MAX_CART_LINES
): Line[] {
  return mergeLinesWithMeta(remote, local, maxLines).lines
}

/** Merges remote and local guest wishlist IDs without duplicates and reports rule-limit overflow. */
export function mergeWishlistsWithMeta(
  remote: readonly string[],
  local: readonly string[],
  maxIds = MAX_WISHLIST_IDS
): WishApplyMetaResult {
  const cap = normalizeMaxLimit(maxIds, MAX_WISHLIST_IDS)
  const cleanRemote = normalizeWishlistInternal(remote)
  const cleanLocal = normalizeWishlistInternal(local)
  const merged =
    cleanLocal.length === 0
      ? cleanRemote
      : normalizeWishlistInternal([...cleanRemote, ...cleanLocal])

  const ids = clampWishlist(merged, cap)
  const dropped = merged.slice(ids.length)
  return {
    ids,
    truncatedCount: dropped.length,
    droppedIds: dropped,
  }
}

/** Merges remote and local guest wishlist IDs without duplicates while enforcing rule limits. */
export function mergeWishlists(
  remote: readonly string[],
  local: readonly string[],
  maxIds = MAX_WISHLIST_IDS
): string[] {
  return mergeWishlistsWithMeta(remote, local, maxIds).ids
}

function countCartTombstones(entries: readonly CartLogEntry[]): number {
  let count = 0
  for (const entry of entries) {
    if (entry.mode === 'absoluteQty' && entry.qty <= 0) {
      count += 1
    }
  }
  return count
}

function countWishTombstones(entries: readonly WishLogEntry[]): number {
  let count = 0
  for (const entry of entries) {
    if (entry.action === 'remove') {
      count += 1
    }
  }
  return count
}

function projectCartWorking(base: readonly Line[], log: CartStateLog): Line[] {
  const working: Line[] = log.hasClear
    ? []
    : normalizeLinesInternal(base)

  for (const entry of log.entries) {
    const idx = working.findIndex(item => item.productId === entry.productId)

    if (entry.mode === 'absoluteQty') {
      if (entry.qty <= 0) {
        if (idx >= 0) working.splice(idx, 1)
      } else if (idx >= 0) {
        working[idx] = { productId: entry.productId, qty: entry.qty }
      } else {
        working.push({ productId: entry.productId, qty: entry.qty })
      }
    } else if (entry.delta > 0) {
      if (idx >= 0) {
        working[idx] = { productId: entry.productId, qty: working[idx].qty + entry.delta }
      } else {
        working.push({ productId: entry.productId, qty: entry.delta })
      }
    }
  }

  return working
}

function projectWishWorking(base: readonly string[], log: WishStateLog): string[] {
  const working = log.hasClear
    ? []
    : normalizeWishlistInternal(base)

  const removedIds = new Set<string>()
  const addedIds: string[] = []

  for (const entry of log.entries) {
    if (entry.action === 'remove') {
      removedIds.add(entry.productId)
    } else {
      addedIds.push(entry.productId)
    }
  }

  const filtered = working.filter(id => !removedIds.has(id))
  const seen = new Set(filtered)

  for (const id of addedIds) {
    if (!seen.has(id)) {
      seen.add(id)
      filtered.push(id)
    }
  }

  return filtered
}

/**
 * Compacts a cart operation into the log while validating active capacity against
 * the un-clamped projected result of (base + candidateLog) and bounding absent-ID tombstones separately.
 */
export function pushCartOpWithResult(
  log: CartStateLog,
  op: CartOp,
  options?: CartPushOptions
): CartPushResult {
  const cap = normalizeMaxLimit(options?.maxLines ?? MAX_CART_LINES, MAX_CART_LINES)
  const tombstoneCap = normalizeTombstoneLimit(options?.maxTombstones, MAX_CART_TOMBSTONES)
  const base = options?.base ?? []

  if (op.type === 'clear') {
    return {
      log: { hasClear: true, entries: [] },
      accepted: true,
    }
  }

  const productId = cleanProductId(op.productId)
  if (!productId) {
    return { log, accepted: false, reason: 'invalid-op' }
  }

  if (op.type === 'setQty' && (typeof op.qty !== 'number' || !Number.isFinite(op.qty))) {
    return { log, accepted: false, reason: 'invalid-op' }
  }

  const entries: CartLogEntry[] = log.entries.map(entry => ({ ...entry }))
  const idx = entries.findIndex(entry => entry.productId === productId)

  if (op.type === 'remove' || (op.type === 'setQty' && Math.floor(op.qty) <= 0)) {
    if (log.hasClear) {
      return {
        log: {
          hasClear: true,
          entries: idx >= 0 ? entries.filter(entry => entry.productId !== productId) : entries,
        },
        accepted: true,
      }
    }

    const tombstone: CartLogEntry = { productId, mode: 'absoluteQty', qty: 0 }
    if (idx >= 0) {
      entries[idx] = tombstone
      return { log: { hasClear: false, entries }, accepted: true }
    }

    const normalizedBase = normalizeLinesInternal(base)
    const existsInBase = normalizedBase.some(item => item.productId === productId)
    if (!existsInBase && countCartTombstones(entries) >= tombstoneCap) {
      return { log, accepted: false, reason: 'tombstone-limit-reached' }
    }

    entries.push(tombstone)
    return { log: { hasClear: false, entries }, accepted: true }
  }

  let candidateLog: CartStateLog
  if (op.type === 'setQty') {
    const qty = Math.floor(op.qty)
    const nextEntry: CartLogEntry = { productId, mode: 'absoluteQty', qty }
    if (idx >= 0) {
      entries[idx] = nextEntry
    } else {
      entries.push(nextEntry)
    }
    candidateLog = { hasClear: log.hasClear, entries }
  } else {
    const rawDelta = op.delta === undefined ? 1 : op.delta
    if (typeof rawDelta !== 'number' || !Number.isFinite(rawDelta)) {
      return { log, accepted: false, reason: 'invalid-op' }
    }
    const delta = Math.floor(rawDelta)
    if (delta < 1) {
      return { log, accepted: false, reason: 'invalid-op' }
    }

    if (idx >= 0) {
      const current = entries[idx]
      if (current.mode === 'absoluteQty') {
        // Preserve absolute baseline semantics: remove (qty: 0) followed by add (+1) produces qty: 1
        entries[idx] = { productId, mode: 'absoluteQty', qty: current.qty + delta }
      } else {
        entries[idx] = { productId, mode: 'relativeAdd', delta: current.delta + delta }
      }
    } else {
      const addedEntry: CartLogEntry = log.hasClear
        ? { productId, mode: 'absoluteQty', qty: delta }
        : { productId, mode: 'relativeAdd', delta }
      entries.push(addedEntry)
    }
    candidateLog = { hasClear: log.hasClear, entries }
  }

  if (cap === 0) {
    return { log, accepted: false, reason: 'limit-reached' }
  }

  const beforeWorking = projectCartWorking(base, log)
  const afterWorking = projectCartWorking(base, candidateLog)
  const alreadyPresent = beforeWorking.some(item => item.productId === productId)

  if (afterWorking.length > cap && (!alreadyPresent || afterWorking.length > beforeWorking.length)) {
    return { log, accepted: false, reason: 'limit-reached' }
  }

  return { log: candidateLog, accepted: true }
}

/** Pushes and compacts a cart operation into a deterministic, bounded operation log. */
export function pushCartOp(
  log: CartStateLog,
  op: CartOp,
  maxLines = MAX_CART_LINES
): CartStateLog {
  return pushCartOpWithResult(log, op, { maxLines }).log
}

/**
 * Applies a compacted cart operation log onto a base snapshot (freeing removed slots before clamping)
 * and reports any truncation beyond maxLines so callers can handle overflow conflicts explicitly.
 */
export function applyCartLogWithMeta(
  base: readonly Line[],
  log: CartStateLog,
  maxLines = MAX_CART_LINES
): CartApplyMetaResult {
  const cap = normalizeMaxLimit(maxLines, MAX_CART_LINES)
  const working = projectCartWorking(base, log)
  const lines = clampLines(working, cap)
  const dropped = working.slice(lines.length)

  return {
    lines,
    truncatedCount: dropped.length,
    droppedIds: dropped.map(item => item.productId),
  }
}

/** Applies a compacted cart operation log onto a base cart snapshot without mutating inputs. */
export function applyCartLog(
  base: readonly Line[],
  log: CartStateLog,
  maxLines = MAX_CART_LINES
): Line[] {
  return applyCartLogWithMeta(base, log, maxLines).lines
}

function orderUniqueCartEntries(rawEntries: readonly CartLogEntry[]): readonly CartLogEntry[] {
  const seen = new Set<string>()
  const removals: CartLogEntry[] = []
  const others: CartLogEntry[] = []

  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') return rawEntries
    const id = cleanProductId((item as { productId?: unknown }).productId)
    if (!id || seen.has(id)) return rawEntries
    seen.add(id)

    const mode = (item as { mode?: unknown }).mode
    const qty = (item as { qty?: unknown }).qty
    if (mode === 'absoluteQty' && typeof qty === 'number' && Number.isFinite(qty) && Math.floor(qty) <= 0) {
      removals.push(item)
    } else {
      others.push(item)
    }
  }

  return removals.length > 0 ? [...removals, ...others] : rawEntries
}

function replayCartEntries(
  initialLog: CartStateLog,
  rawEntries: readonly CartLogEntry[],
  options?: CartPushOptions
): CartMergeResult {
  let log = initialLog
  let droppedCount = 0
  const orderedEntries = orderUniqueCartEntries(rawEntries)

  for (const item of orderedEntries) {
    if (!item || typeof item !== 'object') {
      droppedCount += 1
      continue
    }

    const productId = cleanProductId((item as { productId?: unknown }).productId)
    const mode = (item as { mode?: unknown }).mode
    if (!productId) {
      droppedCount += 1
      continue
    }

    if (mode === 'absoluteQty') {
      const qty = (item as { qty?: unknown }).qty
      if (typeof qty !== 'number' || !Number.isFinite(qty)) {
        droppedCount += 1
        continue
      }
      const res = pushCartOpWithResult(log, { type: 'setQty', productId, qty }, options)
      if (!res.accepted) {
        droppedCount += 1
      } else {
        log = res.log
      }
    } else if (mode === 'relativeAdd') {
      const delta = (item as { delta?: unknown }).delta
      if (typeof delta !== 'number' || !Number.isFinite(delta)) {
        droppedCount += 1
        continue
      }
      const res = pushCartOpWithResult(log, { type: 'add', productId, delta }, options)
      if (!res.accepted) {
        droppedCount += 1
      } else {
        log = res.log
      }
    } else {
      droppedCount += 1
    }
  }

  return { log, accepted: droppedCount === 0, droppedCount }
}

/**
 * Combines two sequential cart operation logs associatively, validating and sanitizing
 * entries while reporting any rejected/dropped operations.
 */
export function mergeCartLogsWithResult(
  first: CartStateLog,
  second: CartStateLog,
  options?: CartPushOptions
): CartMergeResult {
  if (second && second.hasClear === true) {
    const entries = Array.isArray(second.entries) ? second.entries : []
    return replayCartEntries({ hasClear: true, entries: [] }, entries, options)
  }

  const firstBase: CartStateLog = {
    hasClear: Boolean(first && first.hasClear === true),
    entries: [],
  }
  const firstEntries = first && Array.isArray(first.entries) ? first.entries : []
  const secondEntries = second && Array.isArray(second.entries) ? second.entries : []

  const firstMerged = replayCartEntries(firstBase, firstEntries, options)
  const secondMerged = replayCartEntries(firstMerged.log, secondEntries, options)
  const totalDropped = firstMerged.droppedCount + secondMerged.droppedCount

  return {
    log: secondMerged.log,
    accepted: totalDropped === 0,
    droppedCount: totalDropped,
  }
}

/** Combines two sequential cart operation logs associatively. */
export function mergeCartLogs(
  first: CartStateLog,
  second: CartStateLog,
  maxLines = MAX_CART_LINES
): CartStateLog {
  return mergeCartLogsWithResult(first, second, { maxLines }).log
}

/** Sanitizes an untrusted persisted cart operation log by replaying entries through pushCartOpWithResult. */
export function normalizeCartLog(raw: unknown, maxLines = MAX_CART_LINES): CartStateLog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createEmptyCartLog()
  const candidate = raw as { hasClear?: unknown; entries?: unknown }
  const initial: CartStateLog = { hasClear: candidate.hasClear === true, entries: [] }
  if (!Array.isArray(candidate.entries)) return initial

  return replayCartEntries(initial, candidate.entries as CartLogEntry[], { maxLines }).log
}

/**
 * Compacts a wishlist operation into the log while validating active capacity against
 * the un-clamped projected result of (base + candidateLog) and bounding absent-ID tombstones separately.
 */
export function pushWishOpWithResult(
  log: WishStateLog,
  op: WishOp,
  options?: WishPushOptions
): WishPushResult {
  const cap = normalizeMaxLimit(options?.maxIds ?? MAX_WISHLIST_IDS, MAX_WISHLIST_IDS)
  const tombstoneCap = normalizeTombstoneLimit(options?.maxTombstones, MAX_WISH_TOMBSTONES)
  const base = options?.base ?? []

  if (op.type === 'clear') {
    return {
      log: { hasClear: true, entries: [] },
      accepted: true,
    }
  }

  const productId = cleanProductId(op.productId)
  if (!productId) {
    return { log, accepted: false, reason: 'invalid-op' }
  }

  const entries: WishLogEntry[] = log.entries.map(entry => ({ ...entry }))
  const idx = entries.findIndex(entry => entry.productId === productId)

  if (op.type === 'remove') {
    if (log.hasClear) {
      return {
        log: {
          hasClear: true,
          entries: idx >= 0 ? entries.filter(entry => entry.productId !== productId) : entries,
        },
        accepted: true,
      }
    }

    const nextEntry: WishLogEntry = { productId, action: 'remove' }
    if (idx >= 0) {
      entries[idx] = nextEntry
      return { log: { hasClear: false, entries }, accepted: true }
    }

    const normalizedBase = normalizeWishlistInternal(base)
    const existsInBase = normalizedBase.includes(productId)
    if (!existsInBase && countWishTombstones(entries) >= tombstoneCap) {
      return { log, accepted: false, reason: 'tombstone-limit-reached' }
    }

    entries.push(nextEntry)
    return { log: { hasClear: false, entries }, accepted: true }
  }

  // op.type === 'add'
  if (cap === 0) {
    return { log, accepted: false, reason: 'limit-reached' }
  }

  const addEntry: WishLogEntry = { productId, action: 'add' }
  if (idx >= 0) {
    entries[idx] = addEntry
  } else {
    entries.push(addEntry)
  }
  const candidateLog: WishStateLog = { hasClear: log.hasClear, entries }

  const beforeWorking = projectWishWorking(base, log)
  const afterWorking = projectWishWorking(base, candidateLog)
  const alreadyPresent = beforeWorking.includes(productId)

  if (afterWorking.length > cap && (!alreadyPresent || afterWorking.length > beforeWorking.length)) {
    return { log, accepted: false, reason: 'limit-reached' }
  }

  return { log: candidateLog, accepted: true }
}

/** Pushes and compacts a wishlist operation into a deterministic, bounded operation log. */
export function pushWishOp(
  log: WishStateLog,
  op: WishOp,
  maxIds = MAX_WISHLIST_IDS
): WishStateLog {
  return pushWishOpWithResult(log, op, { maxIds }).log
}

/**
 * Applies a compacted wishlist operation log onto a base snapshot (freeing removed slots before clamping)
 * and reports any truncation beyond maxIds so callers can handle overflow conflicts explicitly.
 */
export function applyWishLogWithMeta(
  base: readonly string[],
  log: WishStateLog,
  maxIds = MAX_WISHLIST_IDS
): WishApplyMetaResult {
  const cap = normalizeMaxLimit(maxIds, MAX_WISHLIST_IDS)
  const working = projectWishWorking(base, log)
  const ids = clampWishlist(working, cap)
  const dropped = working.slice(ids.length)

  return {
    ids,
    truncatedCount: dropped.length,
    droppedIds: dropped,
  }
}

/** Applies a compacted wishlist operation log onto a base wishlist without mutating inputs. */
export function applyWishLog(
  base: readonly string[],
  log: WishStateLog,
  maxIds = MAX_WISHLIST_IDS
): string[] {
  return applyWishLogWithMeta(base, log, maxIds).ids
}

function orderUniqueWishEntries(rawEntries: readonly WishLogEntry[]): readonly WishLogEntry[] {
  const seen = new Set<string>()
  const removals: WishLogEntry[] = []
  const others: WishLogEntry[] = []

  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') return rawEntries
    const id = cleanProductId((item as { productId?: unknown }).productId)
    if (!id || seen.has(id)) return rawEntries
    seen.add(id)

    if ((item as { action?: unknown }).action === 'remove') {
      removals.push(item)
    } else {
      others.push(item)
    }
  }

  return removals.length > 0 ? [...removals, ...others] : rawEntries
}

function replayWishEntries(
  initialLog: WishStateLog,
  rawEntries: readonly WishLogEntry[],
  options?: WishPushOptions
): WishMergeResult {
  let log = initialLog
  let droppedCount = 0
  const orderedEntries = orderUniqueWishEntries(rawEntries)

  for (const item of orderedEntries) {
    if (!item || typeof item !== 'object') {
      droppedCount += 1
      continue
    }

    const productId = cleanProductId((item as { productId?: unknown }).productId)
    const action = (item as { action?: unknown }).action
    if (!productId || (action !== 'add' && action !== 'remove')) {
      droppedCount += 1
      continue
    }

    const res = pushWishOpWithResult(log, { type: action, productId }, options)
    if (!res.accepted) {
      droppedCount += 1
    } else {
      log = res.log
    }
  }

  return { log, accepted: droppedCount === 0, droppedCount }
}

/**
 * Combines two sequential wishlist operation logs associatively, validating and sanitizing
 * entries while reporting any rejected/dropped operations.
 */
export function mergeWishLogsWithResult(
  first: WishStateLog,
  second: WishStateLog,
  options?: WishPushOptions
): WishMergeResult {
  if (second && second.hasClear === true) {
    const entries = Array.isArray(second.entries) ? second.entries : []
    return replayWishEntries({ hasClear: true, entries: [] }, entries, options)
  }

  const firstBase: WishStateLog = {
    hasClear: Boolean(first && first.hasClear === true),
    entries: [],
  }
  const firstEntries = first && Array.isArray(first.entries) ? first.entries : []
  const secondEntries = second && Array.isArray(second.entries) ? second.entries : []

  const firstMerged = replayWishEntries(firstBase, firstEntries, options)
  const secondMerged = replayWishEntries(firstMerged.log, secondEntries, options)
  const totalDropped = firstMerged.droppedCount + secondMerged.droppedCount

  return {
    log: secondMerged.log,
    accepted: totalDropped === 0,
    droppedCount: totalDropped,
  }
}

/** Combines two sequential wishlist operation logs associatively. */
export function mergeWishLogs(
  first: WishStateLog,
  second: WishStateLog,
  maxIds = MAX_WISHLIST_IDS
): WishStateLog {
  return mergeWishLogsWithResult(first, second, { maxIds }).log
}

/** Sanitizes an untrusted persisted wishlist operation log by replaying entries through pushWishOpWithResult. */
export function normalizeWishLog(raw: unknown, maxIds = MAX_WISHLIST_IDS): WishStateLog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createEmptyWishLog()
  const candidate = raw as { hasClear?: unknown; entries?: unknown }
  const initial: WishStateLog = { hasClear: candidate.hasClear === true, entries: [] }
  if (!Array.isArray(candidate.entries)) return initial

  return replayWishEntries(initial, candidate.entries as WishLogEntry[], { maxIds }).log
}
