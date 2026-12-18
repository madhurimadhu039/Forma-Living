import { createContext, useContext, useEffect, useState, useRef, ReactNode } from 'react'
import { doc, onSnapshot, runTransaction } from 'firebase/firestore'
import { db } from '../config/firebase'
import { useAuth } from './AuthContext'
import { useProducts } from './ProductContext'
import {
  MAX_CART_LINES,
  MAX_WISHLIST_IDS,
  createEmptyCartLog,
  createEmptyWishLog,
  hasPendingCartOps,
  hasPendingWishOps,
  normalizeLines,
  normalizeWishlist,
  serializeLines,
  serializeWishlist,
  mergeLinesWithMeta,
  mergeWishlistsWithMeta,
  pushCartOpWithResult,
  pushWishOpWithResult,
  applyCartLogWithMeta,
  applyWishLogWithMeta,
  mergeCartLogsWithResult,
  mergeWishLogsWithResult,
  normalizeCartLog,
  normalizeWishLog,
  type Line,
  type CartOp,
  type CartStateLog,
  type CartPushResult,
  type WishOp,
  type WishStateLog,
  type WishPushResult,
  type OpRejectionReason,
} from './cartSyncCore'

export type { Line } from './cartSyncCore'

export interface CartToast {
  id: number
  productName: string
  message: string
}

interface Ctx {
  lines: Line[]
  add: (id: string, name?: string, maxStock?: number) => boolean
  setQty: (id: string, q: number) => void
  clear: () => void
  wishlist: string[]
  toggleWish: (id: string) => void
  toast: CartToast | null
  dismissToast: () => void
  cartAnimating: boolean
}

const C = createContext<Ctx>(null!)
export const useCart = () => useContext(C)

// Guest-only localStorage keys
const CART_STORAGE_KEY = 'cart'
const WISH_STORAGE_KEY = 'wish'
const CART_OWNER_KEY = 'forma_cart_owner'
const WISH_OWNER_KEY = 'forma_wish_owner'
const GUEST_OWNER = 'guest'

// Legacy Phase-0 localStorage keys cleaned up during auth transitions (never treated as Phase 2A truth)
const LEGACY_CART_UNSYNCED_KEY = 'forma_cart_unsynced'
const LEGACY_WISH_UNSYNCED_KEY = 'forma_wish_unsynced'
const LEGACY_CART_OPS_KEY = 'forma_cart_pending_ops'
const LEGACY_WISH_OPS_KEY = 'forma_wish_pending_ops'

// Authenticated UID-keyed sessionStorage prefixes
const CART_SESSION_PREFIX = 'forma_cart_sync_v2:'
const WISH_SESSION_PREFIX = 'forma_wish_sync_v2:'

const INITIAL_RETRY_DELAY_MS = 2000
const MAX_RETRY_DELAY_MS = 30000
const MAX_LISTENER_RETRIES = 6
const MAX_WRITE_RETRIES = 6

const PERMANENT_FIRESTORE_ERROR_CODES = new Set([
  'permission-denied',
  'unauthenticated',
  'invalid-argument',
  'failed-precondition',
  'not-found',
])

interface PersistedSyncState<TItem, TLog> {
  guestSeed: TItem[] | null
  inFlightLog: TLog
  pendingLog: TLog
}

interface SyncConflict {
  reason: 'overflow' | 'merge-overflow' | 'permanent-error'
  droppedIds: string[]
  message: string
}

interface CollectionPushResult<TLog> {
  log: TLog
  accepted: boolean
  reason?: OpRejectionReason
}

interface CollectionApplyResult<TItem> {
  items: TItem[]
  truncatedCount: number
  droppedIds: string[]
}

interface CollectionMergeLogsResult<TLog> {
  log: TLog
  accepted: boolean
  droppedCount: number
}

interface CollectionSyncConfig<TItem, TOp, TLog> {
  name: 'Cart' | 'Wishlist'
  collectionName: 'carts' | 'wishlists'
  fieldKey: 'lines' | 'ids'
  guestStorageKey: string
  guestOwnerKey: string
  legacyKeys: readonly string[]
  sessionPrefix: string
  normalizeItems: (raw: unknown) => TItem[]
  serializeItems: (items: readonly TItem[]) => string
  createEmptyLog: () => TLog
  hasPendingOps: (log: TLog) => boolean
  normalizeLog: (raw: unknown) => TLog
  pushOpWithResult: (
    log: TLog,
    op: TOp,
    base: readonly TItem[]
  ) => CollectionPushResult<TLog>
  applyLogWithMeta: (base: readonly TItem[], log: TLog) => CollectionApplyResult<TItem>
  mergeItemsWithMeta: (
    remote: readonly TItem[],
    local: readonly TItem[]
  ) => CollectionApplyResult<TItem>
  mergeLogsWithResult: (
    first: TLog,
    second: TLog,
    base: readonly TItem[]
  ) => CollectionMergeLogsResult<TLog>
}

class SyncOverflowError extends Error {
  readonly droppedIds: string[]

  constructor(message: string, droppedIds: string[]) {
    super(message)
    this.name = 'SyncOverflowError'
    this.droppedIds = droppedIds
  }
}

function getErrorCode(err: unknown): string {
  return typeof (err as { code?: unknown })?.code === 'string'
    ? (err as { code: string }).code
    : ''
}

function readLocalStorageValue(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch (err) {
    console.warn(`Unable to read localStorage key "${key}":`, err)
    return null
  }
}

function writeLocalStorageValue(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value)
    return true
  } catch (err) {
    console.warn(`Unable to write localStorage key "${key}":`, err)
    return false
  }
}

function removeLocalStorageKeys(keys: readonly string[]): void {
  try {
    for (const k of keys) {
      localStorage.removeItem(k)
    }
  } catch (err) {
    console.warn('Unable to clear localStorage keys:', err)
  }
}

function readInitialGuestCart(): Line[] {
  const owner = readLocalStorageValue(CART_OWNER_KEY)
  // Only restore guest or legacy unowned storage before auth resolves so stale account data never flashes
  if (owner !== null && owner !== GUEST_OWNER) return []
  try {
    return normalizeLines(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) || '[]'))
  } catch {
    return []
  }
}

function readInitialGuestWishlist(): string[] {
  const owner = readLocalStorageValue(WISH_OWNER_KEY)
  if (owner !== null && owner !== GUEST_OWNER) return []
  try {
    return normalizeWishlist(JSON.parse(localStorage.getItem(WISH_STORAGE_KEY) || '[]'))
  } catch {
    return []
  }
}

function readSessionSyncState<TItem, TLog>(
  key: string,
  normalizeItems: (raw: unknown) => TItem[],
  normalizeLog: (raw: unknown) => TLog,
  createEmptyLog: () => TLog
): PersistedSyncState<TItem, TLog> {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) {
      return {
        guestSeed: null,
        inFlightLog: createEmptyLog(),
        pendingLog: createEmptyLog(),
      }
    }
    const parsed = JSON.parse(raw) as Partial<PersistedSyncState<TItem, TLog>> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        guestSeed: null,
        inFlightLog: createEmptyLog(),
        pendingLog: createEmptyLog(),
      }
    }
    const normalizedSeed = Array.isArray(parsed.guestSeed)
      ? normalizeItems(parsed.guestSeed)
      : null
    return {
      guestSeed: normalizedSeed && normalizedSeed.length > 0 ? normalizedSeed : null,
      inFlightLog: normalizeLog(parsed.inFlightLog),
      pendingLog: normalizeLog(parsed.pendingLog),
    }
  } catch (err) {
    console.warn(`Unable to read sessionStorage key "${key}":`, err)
    return {
      guestSeed: null,
      inFlightLog: createEmptyLog(),
      pendingLog: createEmptyLog(),
    }
  }
}

function writeSessionSyncState<TItem, TLog>(
  key: string,
  state: PersistedSyncState<TItem, TLog>,
  hasPendingOps: (log: TLog) => boolean
): boolean {
  try {
    if (
      state.guestSeed === null &&
      !hasPendingOps(state.inFlightLog) &&
      !hasPendingOps(state.pendingLog)
    ) {
      sessionStorage.removeItem(key)
      return true
    }
    sessionStorage.setItem(key, JSON.stringify(state))
    return true
  } catch (err) {
    console.warn(`Unable to persist sessionStorage key "${key}":`, err)
    return false
  }
}

const CART_SYNC_CONFIG: CollectionSyncConfig<Line, CartOp, CartStateLog> = {
  name: 'Cart',
  collectionName: 'carts',
  fieldKey: 'lines',
  guestStorageKey: CART_STORAGE_KEY,
  guestOwnerKey: CART_OWNER_KEY,
  legacyKeys: [LEGACY_CART_UNSYNCED_KEY, LEGACY_CART_OPS_KEY],
  sessionPrefix: CART_SESSION_PREFIX,
  normalizeItems: raw => normalizeLines(raw),
  serializeItems: items => serializeLines(items),
  createEmptyLog: createEmptyCartLog,
  hasPendingOps: hasPendingCartOps,
  normalizeLog: raw => normalizeCartLog(raw),
  pushOpWithResult: (log, op, base): CartPushResult =>
    pushCartOpWithResult(log, op, { base }),
  applyLogWithMeta: (base, log) => {
    const res = applyCartLogWithMeta(base, log)
    return {
      items: res.lines,
      truncatedCount: res.truncatedCount,
      droppedIds: res.droppedIds,
    }
  },
  mergeItemsWithMeta: (remote, local) => {
    const res = mergeLinesWithMeta(remote, local)
    return {
      items: res.lines,
      truncatedCount: res.truncatedCount,
      droppedIds: res.droppedIds,
    }
  },
  mergeLogsWithResult: (first, second, base) =>
    mergeCartLogsWithResult(first, second, { base }),
}

const WISH_SYNC_CONFIG: CollectionSyncConfig<string, WishOp, WishStateLog> = {
  name: 'Wishlist',
  collectionName: 'wishlists',
  fieldKey: 'ids',
  guestStorageKey: WISH_STORAGE_KEY,
  guestOwnerKey: WISH_OWNER_KEY,
  legacyKeys: [LEGACY_WISH_UNSYNCED_KEY, LEGACY_WISH_OPS_KEY],
  sessionPrefix: WISH_SESSION_PREFIX,
  normalizeItems: raw => normalizeWishlist(raw),
  serializeItems: items => serializeWishlist(items),
  createEmptyLog: createEmptyWishLog,
  hasPendingOps: hasPendingWishOps,
  normalizeLog: raw => normalizeWishLog(raw),
  pushOpWithResult: (log, op, base): WishPushResult =>
    pushWishOpWithResult(log, op, { base }),
  applyLogWithMeta: (base, log) => {
    const res = applyWishLogWithMeta(base, log)
    return {
      items: res.ids,
      truncatedCount: res.truncatedCount,
      droppedIds: res.droppedIds,
    }
  },
  mergeItemsWithMeta: (remote, local) => {
    const res = mergeWishlistsWithMeta(remote, local)
    return {
      items: res.ids,
      truncatedCount: res.truncatedCount,
      droppedIds: res.droppedIds,
    }
  },
  mergeLogsWithResult: (first, second, base) =>
    mergeWishLogsWithResult(first, second, { base }),
}

interface CollectionSyncController<TItem, TOp> {
  activateAuthState: (uid: string | null, prevUid: string | null) => () => void
  enqueueOp: (
    op: TOp,
    options?: { fromPreAuthReplay?: boolean }
  ) => CollectionPushResult<unknown> | { accepted: boolean; reason?: OpRejectionReason }
  getConflict: () => SyncConflict | null
  getRejectedOps: () => readonly { op: TOp; reason: OpRejectionReason }[]
}

/**
 * Creates an independent, epoch-guarded collection sync controller managing:
 * - UID-keyed sessionStorage persistence (guestSeed, inFlightLog, pendingLog)
 * - guest-only localStorage isolation and lossless capture into UID sessionStorage
 * - real-time onSnapshot hydration without resetting retry counters on cached snapshots
 * - serialized Firestore runTransaction flushes with bounded backoff and overflow abort
 *
 * Known Firestore rules limitation: carts/{uid} and wishlists/{uid} forbid operation IDs,
 * so a page reload occurring after a relative 'add' commits on Firestore but before the
 * client receives the transaction ACK can replay that single relative increment once.
 */
function createCollectionSyncController<TItem, TOp, TLog>(
  config: CollectionSyncConfig<TItem, TOp, TLog>,
  itemsRef: { current: TItem[] },
  setItems: (next: TItem[]) => void
): CollectionSyncController<TItem, TOp> {
  let sessionEpoch = 0
  let activeUid: string | null = null
  let serverBaseline: TItem[] | null = null
  let guestSeed: TItem[] | null = null
  let inFlightLog: TLog = config.createEmptyLog()
  let pendingLog: TLog = config.createEmptyLog()
  let guestStorageCleanupPending = false

  let isFlushing = false
  let flushScheduled = false
  let listenerRetryCount = 0
  let writeRetryCount = 0
  let listenerRetryTimer: ReturnType<typeof setTimeout> | null = null
  let writeRetryTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeSnapshot: (() => void) | null = null
  let removeOnlineListener: (() => void) | null = null

  let permanentError = false
  let syncConflict: SyncConflict | null = null
  let rejectedPreAuthOps: { op: TOp; reason: OpRejectionReason }[] = []

  const getSessionKey = (uid: string): string => `${config.sessionPrefix}${uid}`

  const clearTimersAndListeners = () => {
    flushScheduled = false
    if (listenerRetryTimer !== null) {
      clearTimeout(listenerRetryTimer)
      listenerRetryTimer = null
    }
    if (writeRetryTimer !== null) {
      clearTimeout(writeRetryTimer)
      writeRetryTimer = null
    }
    if (unsubscribeSnapshot) {
      unsubscribeSnapshot()
      unsubscribeSnapshot = null
    }
    if (removeOnlineListener) {
      removeOnlineListener()
      removeOnlineListener = null
    }
  }

  const persistCurrentUidState = (uid: string): boolean =>
    writeSessionSyncState(
      getSessionKey(uid),
      { guestSeed, inFlightLog, pendingLog },
      config.hasPendingOps
    )

  const getEffectiveSeedBase = (): TItem[] => {
    const base = serverBaseline ?? []
    if (guestSeed === null) return base
    return config.mergeItemsWithMeta(base, guestSeed).items
  }

  const getEffectivePendingBase = (): TItem[] => {
    const seedBase = getEffectiveSeedBase()
    if (!config.hasPendingOps(inFlightLog)) return seedBase
    return config.applyLogWithMeta(seedBase, inFlightLog).items
  }

  const reprojectUiState = () => {
    const afterInFlight = getEffectivePendingBase()
    const projected = config.applyLogWithMeta(afterInFlight, pendingLog)
    if (config.serializeItems(projected.items) !== config.serializeItems(itemsRef.current)) {
      itemsRef.current = projected.items
      setItems(projected.items)
    }
  }

  const scheduleFlush = (expectedEpoch: number) => {
    if (flushScheduled || expectedEpoch !== sessionEpoch || !activeUid) return
    if (isFlushing || permanentError || syncConflict !== null) return
    if (guestSeed === null && !config.hasPendingOps(pendingLog)) return

    flushScheduled = true
    queueMicrotask(() => {
      if (expectedEpoch !== sessionEpoch) return
      flushScheduled = false
      void flush(expectedEpoch)
    })
  }

  const flush = async (expectedEpoch: number): Promise<void> => {
    if (expectedEpoch !== sessionEpoch) return
    const uid = activeUid
    if (!uid || isFlushing || permanentError || syncConflict !== null) return
    if (guestSeed === null && !config.hasPendingOps(pendingLog)) return

    if (writeRetryTimer !== null) {
      clearTimeout(writeRetryTimer)
      writeRetryTimer = null
    }

    const seedBase = getEffectiveSeedBase()
    if (config.hasPendingOps(pendingLog)) {
      if (config.hasPendingOps(inFlightLog)) {
        const merged = config.mergeLogsWithResult(inFlightLog, pendingLog, seedBase)
        if (!merged.accepted) {
          syncConflict = {
            reason: 'merge-overflow',
            droppedIds: [],
            message: `${config.name} queue consolidation dropped ${merged.droppedCount} operation(s); sync paused to preserve state.`,
          }
          console.error(syncConflict.message)
          return
        }
        inFlightLog = merged.log
      } else {
        inFlightLog = pendingLog
      }
      pendingLog = config.createEmptyLog()
    }

    // Persist inFlightLog + pendingLog + guestSeed before starting the transaction
    persistCurrentUidState(uid)

    const capturedGuestSeed = guestSeed
    const capturedInFlight = inFlightLog
    isFlushing = true

    try {
      const committedItems = await runTransaction(db, async transaction => {
        const docRef = doc(db, config.collectionName, uid)
        const snap = await transaction.get(docRef)
        const rawRemote = snap.exists() ? snap.data()?.[config.fieldKey] : []
        const remoteArray = Array.isArray(rawRemote) ? (rawRemote as TItem[]) : []
        const normalizedRemote = config.normalizeItems(remoteArray)

        let txBase: readonly TItem[] = remoteArray
        if (capturedGuestSeed !== null) {
          const guestMerge = config.mergeItemsWithMeta(remoteArray, capturedGuestSeed)
          if (guestMerge.truncatedCount > 0) {
            throw new SyncOverflowError(
              `${config.name} guest merge exceeds Firestore limit (${guestMerge.droppedIds.join(', ')})`,
              guestMerge.droppedIds
            )
          }
          txBase = guestMerge.items
        }

        const applied = config.applyLogWithMeta(txBase, capturedInFlight)
        if (applied.truncatedCount > 0) {
          throw new SyncOverflowError(
            `${config.name} transaction overflow exceeds Firestore limit (${applied.droppedIds.join(', ')})`,
            applied.droppedIds
          )
        }

        const remoteMatches =
          config.serializeItems(applied.items) === config.serializeItems(normalizedRemote)
        const shouldWrite = snap.exists() ? !remoteMatches : applied.items.length > 0

        if (shouldWrite) {
          transaction.set(docRef, { [config.fieldKey]: applied.items })
        }

        return applied.items
      })

      if (expectedEpoch !== sessionEpoch || activeUid !== uid) return

      isFlushing = false
      writeRetryCount = 0
      serverBaseline = committedItems
      guestSeed = null
      inFlightLog = config.createEmptyLog()

      if (guestStorageCleanupPending) {
        removeLocalStorageKeys([
          config.guestStorageKey,
          config.guestOwnerKey,
          ...config.legacyKeys,
        ])
        guestStorageCleanupPending = false
      }

      persistCurrentUidState(uid)
      reprojectUiState()

      if (config.hasPendingOps(pendingLog)) {
        scheduleFlush(expectedEpoch)
      }
    } catch (err) {
      if (expectedEpoch !== sessionEpoch || activeUid !== uid) return

      isFlushing = false

      // Reconstruct unified pending queue (inFlight ahead of any ops added during await)
      if (config.hasPendingOps(inFlightLog)) {
        const restored = config.mergeLogsWithResult(
          inFlightLog,
          pendingLog,
          getEffectiveSeedBase()
        )
        inFlightLog = config.createEmptyLog()
        pendingLog = restored.log
        if (!restored.accepted) {
          syncConflict = {
            reason: 'merge-overflow',
            droppedIds: [],
            message: `${config.name} recovery merge dropped ${restored.droppedCount} operation(s); sync paused.`,
          }
        }
      }

      persistCurrentUidState(uid)
      reprojectUiState()

      if (err instanceof SyncOverflowError) {
        syncConflict = {
          reason: 'overflow',
          droppedIds: err.droppedIds,
          message: err.message,
        }
        console.error(`${config.name} Firestore sync paused due to overflow conflict:`, err.droppedIds)
        return
      }

      if (syncConflict !== null) return

      const errCode = getErrorCode(err)
      if (PERMANENT_FIRESTORE_ERROR_CODES.has(errCode)) {
        permanentError = true
        syncConflict = {
          reason: 'permanent-error',
          droppedIds: [],
          message: `${config.name} Firestore write stopped (${errCode}); pending operations retained in sessionStorage.`,
        }
        console.error(syncConflict.message, err)
        return
      }

      if (writeRetryCount >= MAX_WRITE_RETRIES) {
        console.error(
          `${config.name} Firestore transaction failed after ${MAX_WRITE_RETRIES} retries; pending operations preserved in sessionStorage:`,
          err
        )
        return
      }

      const delayMs = Math.min(
        INITIAL_RETRY_DELAY_MS * Math.pow(2, writeRetryCount),
        MAX_RETRY_DELAY_MS
      )
      writeRetryCount += 1

      console.warn(
        `${config.name} Firestore write error (retrying in ${delayMs}ms, attempt ${writeRetryCount}/${MAX_WRITE_RETRIES}; operations preserved):`,
        err
      )

      writeRetryTimer = setTimeout(() => {
        writeRetryTimer = null
        if (expectedEpoch !== sessionEpoch) return
        void flush(expectedEpoch)
      }, delayMs)
    }
  }

  const subscribe = (uid: string, expectedEpoch: number) => {
    if (expectedEpoch !== sessionEpoch || activeUid !== uid) return

    if (listenerRetryTimer !== null) {
      clearTimeout(listenerRetryTimer)
      listenerRetryTimer = null
    }
    if (unsubscribeSnapshot) {
      unsubscribeSnapshot()
      unsubscribeSnapshot = null
    }

    let isCurrentListener = true
    let unsubscribe: (() => void) | null = null

    unsubscribe = onSnapshot(
      doc(db, config.collectionName, uid),
      snap => {
        if (expectedEpoch !== sessionEpoch || !isCurrentListener || activeUid !== uid) return

        // Reset retry counter ONLY on server-confirmed snapshots, never on cached snapshots
        if (!snap.metadata.fromCache) {
          listenerRetryCount = 0
        }

        const remoteItems = snap.exists()
          ? config.normalizeItems(snap.data()?.[config.fieldKey])
          : []

        // Ignore local latency-compensation echoes while local mutations/flushes are pending
        if (
          snap.metadata.hasPendingWrites &&
          (isFlushing ||
            config.hasPendingOps(inFlightLog) ||
            config.hasPendingOps(pendingLog))
        ) {
          return
        }

        serverBaseline = remoteItems
        reprojectUiState()

        if (guestSeed !== null || config.hasPendingOps(pendingLog)) {
          scheduleFlush(expectedEpoch)
        }
      },
      err => {
        if (expectedEpoch !== sessionEpoch || !isCurrentListener || activeUid !== uid) return
        isCurrentListener = false
        unsubscribe?.()
        if (unsubscribeSnapshot === unsubscribe) {
          unsubscribeSnapshot = null
        }

        const errCode = getErrorCode(err)
        if (PERMANENT_FIRESTORE_ERROR_CODES.has(errCode)) {
          permanentError = true
          syncConflict = {
            reason: 'permanent-error',
            droppedIds: [],
            message: `${config.name} Firestore listener stopped (${errCode}); pending operations retained.`,
          }
          console.error(syncConflict.message, err)
          return
        }

        if (listenerRetryCount >= MAX_LISTENER_RETRIES) {
          console.error(
            `${config.name} Firestore listener failed after ${MAX_LISTENER_RETRIES} retries; pending operations preserved:`,
            err
          )
          return
        }

        const delayMs = Math.min(
          INITIAL_RETRY_DELAY_MS * Math.pow(2, listenerRetryCount),
          MAX_RETRY_DELAY_MS
        )
        listenerRetryCount += 1

        console.warn(
          `${config.name} Firestore listener error (retrying in ${delayMs}ms, attempt ${listenerRetryCount}/${MAX_LISTENER_RETRIES}):`,
          err
        )

        listenerRetryTimer = setTimeout(() => {
          listenerRetryTimer = null
          subscribe(uid, expectedEpoch)
        }, delayMs)
      }
    )

    if (isCurrentListener && expectedEpoch === sessionEpoch && activeUid === uid) {
      unsubscribeSnapshot = unsubscribe
    } else {
      unsubscribe()
    }
  }

  const activateAuthState = (uid: string | null, prevUid: string | null): (() => void) => {
    sessionEpoch += 1
    const epoch = sessionEpoch

    clearTimersAndListeners()
    isFlushing = false
    listenerRetryCount = 0
    writeRetryCount = 0
    permanentError = false
    syncConflict = null
    rejectedPreAuthOps = []
    serverBaseline = null
    guestSeed = null
    inFlightLog = config.createEmptyLog()
    pendingLog = config.createEmptyLog()
    guestStorageCleanupPending = false

    // Do NOT delete UID-keyed sessionStorage on logout/switch so un-ACKed operations survive for that UID
    if (!uid) {
      activeUid = null

      if (prevUid !== null) {
        // Explicit sign-out: reset UI state and clear guest localStorage without deleting prevUid sessionStorage
        itemsRef.current = []
        setItems([])
        removeLocalStorageKeys([
          config.guestStorageKey,
          config.guestOwnerKey,
          ...config.legacyKeys,
        ])
      } else {
        // Unauthenticated boot: purge any stale non-guest account cache in localStorage
        const cachedOwner = readLocalStorageValue(config.guestOwnerKey)
        if (cachedOwner !== null && cachedOwner !== GUEST_OWNER) {
          itemsRef.current = []
          setItems([])
          removeLocalStorageKeys([
            config.guestStorageKey,
            config.guestOwnerKey,
            ...config.legacyKeys,
          ])
        }
      }

      return () => {
        if (epoch === sessionEpoch) {
          sessionEpoch += 1
          clearTimersAndListeners()
          isFlushing = false
        }
      }
    }

    // Authenticated transition (null -> uid or uidA -> uidB)
    activeUid = uid

    if (prevUid !== null && prevUid !== uid) {
      // Account switch: immediately clear previous user's in-memory UI state without deleting prevUid sessionStorage
      itemsRef.current = []
      setItems([])
    }

    const sessionKey = getSessionKey(uid)
    const restored = readSessionSyncState(
      sessionKey,
      config.normalizeItems,
      config.normalizeLog,
      config.createEmptyLog
    )

    guestSeed = restored.guestSeed
    inFlightLog = config.createEmptyLog()
    pendingLog = restored.pendingLog

    if (config.hasPendingOps(restored.inFlightLog)) {
      const consolidated = config.mergeLogsWithResult(
        restored.inFlightLog,
        restored.pendingLog,
        guestSeed ?? []
      )
      pendingLog = consolidated.log
      if (!consolidated.accepted) {
        syncConflict = {
          reason: 'merge-overflow',
          droppedIds: [],
          message: `${config.name} session restore dropped ${consolidated.droppedCount} operation(s); sync paused.`,
        }
      }
      persistCurrentUidState(uid)
    }

    // Safe guest-to-user capture: persist guest items into UID sessionStorage before clearing guest localStorage
    const cachedOwner = readLocalStorageValue(config.guestOwnerKey)
    if (cachedOwner === GUEST_OWNER || cachedOwner === null) {
      let guestItems: TItem[] = []
      try {
        guestItems = config.normalizeItems(
          JSON.parse(localStorage.getItem(config.guestStorageKey) || '[]')
        )
      } catch {
        guestItems = []
      }

      if (guestItems.length > 0) {
        if (guestSeed === null) {
          guestSeed = guestItems
        } else {
          const combinedSeed = config.mergeItemsWithMeta(guestSeed, guestItems)
          guestSeed = combinedSeed.items
          if (combinedSeed.truncatedCount > 0) {
            syncConflict = {
              reason: 'merge-overflow',
              droppedIds: combinedSeed.droppedIds,
              message: `${config.name} guest seed capture overflowed (${combinedSeed.droppedIds.join(', ')})`,
            }
          }
        }

        const persisted = persistCurrentUidState(uid)
        if (persisted) {
          removeLocalStorageKeys([
            config.guestStorageKey,
            config.guestOwnerKey,
            ...config.legacyKeys,
          ])
        } else {
          // Never discard guest data if sessionStorage persistence failed; retry removal after ACK
          guestStorageCleanupPending = true
        }
      } else if (cachedOwner === GUEST_OWNER) {
        removeLocalStorageKeys([
          config.guestStorageKey,
          config.guestOwnerKey,
          ...config.legacyKeys,
        ])
      } else {
        removeLocalStorageKeys(config.legacyKeys)
      }
    } else if (cachedOwner !== uid) {
      // Stale non-guest localStorage belonging to another UID
      removeLocalStorageKeys([
        config.guestStorageKey,
        config.guestOwnerKey,
        ...config.legacyKeys,
      ])
    } else {
      // Remove legacy un-scoped phase-0 keys once signed in
      removeLocalStorageKeys(config.legacyKeys)
    }

    reprojectUiState()

    if (typeof window !== 'undefined') {
      const handleOnline = () => {
        if (epoch !== sessionEpoch || activeUid !== uid) return
        writeRetryCount = 0
        if (!unsubscribeSnapshot && !permanentError) {
          listenerRetryCount = 0
          subscribe(uid, epoch)
        }
        if (guestSeed !== null || config.hasPendingOps(pendingLog)) {
          void flush(epoch)
        }
      }
      window.addEventListener('online', handleOnline)
      removeOnlineListener = () => window.removeEventListener('online', handleOnline)
    }

    subscribe(uid, epoch)
    if (guestSeed !== null || config.hasPendingOps(pendingLog)) {
      scheduleFlush(epoch)
    }

    return () => {
      if (epoch === sessionEpoch) {
        sessionEpoch += 1
        clearTimersAndListeners()
        isFlushing = false
      }
    }
  }

  const enqueueOp = (op: TOp): CollectionPushResult<TLog> | { accepted: boolean; reason?: OpRejectionReason } => {
    const uid = activeUid
    if (!uid) {
      return { accepted: false, reason: 'invalid-op' }
    }

    const effectiveBase = getEffectivePendingBase()
    const res = config.pushOpWithResult(pendingLog, op, effectiveBase)
    if (!res.accepted) {
      return res
    }

    pendingLog = res.log
    if (syncConflict?.reason === 'overflow') {
      syncConflict = null
    }
    persistCurrentUidState(uid)
    reprojectUiState()
    scheduleFlush(sessionEpoch)
    return res
  }

  const recordRejectedOp = (op: TOp, reason: OpRejectionReason) => {
    rejectedPreAuthOps.push({ op, reason })
    console.warn(
      `${config.name} pre-auth operation rejected (${reason}) and not silently dropped:`,
      op
    )
  }

  return {
    activateAuthState,
    enqueueOp: (op: TOp, options?: { fromPreAuthReplay?: boolean }) => {
      const res = enqueueOp(op)
      if (options?.fromPreAuthReplay && !res.accepted && res.reason && activeUid) {
        recordRejectedOp(op, res.reason)
      }
      return res
    },
    getConflict: () => syncConflict,
    getRejectedOps: () => rejectedPreAuthOps,
  }
}

export function CartProvider({ children }: { children: ReactNode }) {
  const { user, loading: authLoading } = useAuth()
  const { getProductById } = useProducts()
  const [lines, setLines] = useState<Line[]>(readInitialGuestCart)
  const [wishlist, setWish] = useState<string[]>(readInitialGuestWishlist)
  const [toast, setToast] = useState<CartToast | null>(null)
  const [cartAnimating, setCartAnimating] = useState(false)

  const linesRef = useRef<Line[]>(lines)
  const wishlistRef = useRef<string[]>(wishlist)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevUidRef = useRef<string | null>(null)
  const preAuthCartOpsRef = useRef<CartOp[]>([])
  const preAuthWishOpsRef = useRef<WishOp[]>([])

  const cartControllerRef = useRef<CollectionSyncController<Line, CartOp> | null>(null)
  if (!cartControllerRef.current) {
    cartControllerRef.current = createCollectionSyncController(
      CART_SYNC_CONFIG,
      linesRef,
      setLines
    )
  }

  const wishControllerRef = useRef<CollectionSyncController<string, WishOp> | null>(null)
  if (!wishControllerRef.current) {
    wishControllerRef.current = createCollectionSyncController(
      WISH_SYNC_CONFIG,
      wishlistRef,
      setWish
    )
  }

  useEffect(() => {
    linesRef.current = lines
  }, [lines])

  useEffect(() => {
    wishlistRef.current = wishlist
  }, [wishlist])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      if (animTimerRef.current) clearTimeout(animTimerRef.current)
    }
  }, [])

  // Coordinate auth transitions and replay pre-auth buffered operations exactly once
  useEffect(() => {
    if (authLoading) return

    const uid = user?.uid ?? null
    const prevUid = prevUidRef.current
    prevUidRef.current = uid

    const cleanupCart = cartControllerRef.current!.activateAuthState(uid, prevUid)
    const cleanupWish = wishControllerRef.current!.activateAuthState(uid, prevUid)

    const bufferedCartOps = preAuthCartOpsRef.current
    const bufferedWishOps = preAuthWishOpsRef.current
    preAuthCartOpsRef.current = []
    preAuthWishOpsRef.current = []

    const isFreshAuthResolution = prevUid === null
    if (isFreshAuthResolution && (bufferedCartOps.length > 0 || bufferedWishOps.length > 0)) {
      if (uid) {
        for (const op of bufferedCartOps) {
          cartControllerRef.current!.enqueueOp(op, { fromPreAuthReplay: true })
        }
        for (const op of bufferedWishOps) {
          wishControllerRef.current!.enqueueOp(op, { fromPreAuthReplay: true })
        }
      } else {
        // Guest resolution: replay pre-auth operations onto clean local guest storage (never double-counting)
        if (bufferedCartOps.length > 0) {
          const guestBaseCart = readInitialGuestCart()
          let cartLog = createEmptyCartLog()
          for (const op of bufferedCartOps) {
            const res = pushCartOpWithResult(cartLog, op, { base: guestBaseCart })
            if (res.accepted) {
              cartLog = res.log
            } else {
              console.warn(`Guest pre-auth Cart operation rejected (${res.reason}):`, op)
            }
          }
          const appliedCart = applyCartLogWithMeta(guestBaseCart, cartLog)
          if (appliedCart.truncatedCount > 0) {
            console.warn('Guest pre-auth Cart replay truncated IDs:', appliedCart.droppedIds)
          }
          linesRef.current = appliedCart.lines
          setLines(appliedCart.lines)
        }

        if (bufferedWishOps.length > 0) {
          const guestBaseWish = readInitialGuestWishlist()
          let wishLog = createEmptyWishLog()
          for (const op of bufferedWishOps) {
            const res = pushWishOpWithResult(wishLog, op, { base: guestBaseWish })
            if (res.accepted) {
              wishLog = res.log
            } else {
              console.warn(`Guest pre-auth Wishlist operation rejected (${res.reason}):`, op)
            }
          }
          const appliedWish = applyWishLogWithMeta(guestBaseWish, wishLog)
          if (appliedWish.truncatedCount > 0) {
            console.warn('Guest pre-auth Wishlist replay truncated IDs:', appliedWish.droppedIds)
          }
          wishlistRef.current = appliedWish.ids
          setWish(appliedWish.ids)
        }
      }
    }

    return () => {
      cleanupCart()
      cleanupWish()
    }
  }, [user?.uid, authLoading])

  // Guest-only localStorage persistence (authenticated persistence lives solely in UID sessionStorage)
  useEffect(() => {
    if (authLoading || user) return
    const normalized = normalizeLines(lines)
    if (serializeLines(normalized) !== serializeLines(linesRef.current)) return
    if (writeLocalStorageValue(CART_STORAGE_KEY, JSON.stringify(normalized))) {
      writeLocalStorageValue(CART_OWNER_KEY, GUEST_OWNER)
    }
  }, [lines, user, authLoading])

  useEffect(() => {
    if (authLoading || user) return
    const normalized = normalizeWishlist(wishlist)
    if (serializeWishlist(normalized) !== serializeWishlist(wishlistRef.current)) return
    if (writeLocalStorageValue(WISH_STORAGE_KEY, JSON.stringify(normalized))) {
      writeLocalStorageValue(WISH_OWNER_KEY, GUEST_OWNER)
    }
  }, [wishlist, user, authLoading])

  const dismissToast = () => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current)
    }
    setToast(null)
  }

  const triggerCartNotification = (productName: string) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current)
    }
    const toastId = Date.now()
    setToast({
      id: toastId,
      productName,
      message: `${productName} added to your cart`,
    })

    toastTimerRef.current = setTimeout(() => {
      setToast(curr => (curr?.id === toastId ? null : curr))
    }, 3000)

    if (animTimerRef.current) {
      clearTimeout(animTimerRef.current)
    }
    setCartAnimating(true)
    animTimerRef.current = setTimeout(() => {
      setCartAnimating(false)
    }, 900)
  }

  const add = (id: string, customName?: string, customStock?: number): boolean => {
    if (!id || typeof id !== 'string') return false
    const cleanId = id.trim()
    if (!cleanId) return false

    const prod = getProductById(cleanId)
    const availableStock = customStock !== undefined ? customStock : prod ? prod.stock : undefined

    if (availableStock !== undefined && availableStock <= 0) {
      return false
    }

    const current = linesRef.current
    const existing = current.find(x => x.productId === cleanId)
    const currentQty = existing ? existing.qty : 0

    if (availableStock !== undefined && currentQty >= availableStock) {
      return false
    }

    if (!authLoading && user) {
      const res = cartControllerRef.current!.enqueueOp({ type: 'add', productId: cleanId })
      if (!res.accepted) {
        return false
      }
    } else {
      if (!existing && current.length >= MAX_CART_LINES) {
        return false
      }

      const next = existing
        ? current.map(x => (x.productId === cleanId ? { ...x, qty: x.qty + 1 } : x))
        : [...current, { productId: cleanId, qty: 1 }]

      if (authLoading) {
        preAuthCartOpsRef.current.push({ type: 'add', productId: cleanId })
      }

      linesRef.current = next
      setLines(next)
    }

    const resolvedName = (customName && customName.trim()) || prod?.name || 'Product'
    triggerCartNotification(resolvedName)
    return true
  }

  const setQty = (id: string, q: number) => {
    if (!id || typeof id !== 'string') return
    const cleanId = id.trim()
    if (!cleanId) return
    if (typeof q !== 'number' || !Number.isFinite(q)) return
    const normalizedQty = Math.floor(q)

    if (!authLoading && user) {
      const res = cartControllerRef.current!.enqueueOp({
        type: 'setQty',
        productId: cleanId,
        qty: normalizedQty,
      })
      if (!res.accepted) {
        console.warn(`Cart setQty rejected (${res.reason}) for ${cleanId}`)
      }
      return
    }

    if (authLoading) {
      preAuthCartOpsRef.current.push({
        type: 'setQty',
        productId: cleanId,
        qty: normalizedQty,
      })
    }

    const current = linesRef.current
    const next =
      normalizedQty <= 0
        ? current.filter(x => x.productId !== cleanId)
        : current.map(x => (x.productId === cleanId ? { ...x, qty: normalizedQty } : x))

    linesRef.current = next
    setLines(next)
  }

  const clear = () => {
    if (!authLoading && user) {
      cartControllerRef.current!.enqueueOp({ type: 'clear' })
      return
    }

    if (authLoading) {
      preAuthCartOpsRef.current.push({ type: 'clear' })
    }

    linesRef.current = []
    setLines([])
  }

  const toggleWish = (id: string) => {
    if (!id || typeof id !== 'string') return
    const cleanId = id.trim()
    if (!cleanId) return

    const current = wishlistRef.current
    const isRemoving = current.includes(cleanId)
    const op: WishOp = { type: isRemoving ? 'remove' : 'add', productId: cleanId }

    if (!authLoading && user) {
      const res = wishControllerRef.current!.enqueueOp(op)
      if (!res.accepted) {
        console.warn(`Wishlist toggle rejected (${res.reason}) for ${cleanId}`)
      }
      return
    }

    if (!isRemoving && current.length >= MAX_WISHLIST_IDS) return

    if (authLoading) {
      preAuthWishOpsRef.current.push(op)
    }

    const next = isRemoving
      ? current.filter(x => x !== cleanId)
      : [...current, cleanId]
    wishlistRef.current = next
    setWish(next)
  }

  return (
    <C.Provider
      value={{
        lines,
        add,
        setQty,
        clear,
        wishlist,
        toggleWish,
        toast,
        dismissToast,
        cartAnimating,
      }}
    >
      {children}
    </C.Provider>
  )
}
