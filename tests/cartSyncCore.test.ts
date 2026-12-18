import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_CART_LINES,
  MAX_WISHLIST_IDS,
  MAX_CART_TOMBSTONES,
  MAX_WISH_TOMBSTONES,
  createEmptyCartLog,
  createEmptyWishLog,
  hasPendingCartOps,
  hasPendingWishOps,
  clampLines,
  clampWishlist,
  normalizeLines,
  normalizeWishlist,
  serializeLines,
  serializeWishlist,
  mergeLines,
  mergeLinesWithMeta,
  mergeWishlists,
  mergeWishlistsWithMeta,
  pushCartOp,
  pushCartOpWithResult,
  applyCartLog,
  applyCartLogWithMeta,
  mergeCartLogs,
  mergeCartLogsWithResult,
  normalizeCartLog,
  pushWishOp,
  pushWishOpWithResult,
  applyWishLog,
  applyWishLogWithMeta,
  mergeWishLogs,
  mergeWishLogsWithResult,
  normalizeWishLog,
  type CartStateLog,
  type Line,
  type WishStateLog,
} from '../src/contexts/cartSyncCore.ts'

describe('cartSyncCore P0 pure helper tests', () => {
  describe('1. Operation compaction and ordering', () => {
    it('add -> setQty -> remove -> add produces qty 1 without incrementing old server quantity', () => {
      const base: Line[] = [
        { productId: 'p1', qty: 10 },
        { productId: 'p2', qty: 2 },
      ]
      let log = createEmptyCartLog()
      log = pushCartOpWithResult(log, { type: 'add', productId: 'p1' }, { base }).log
      log = pushCartOpWithResult(log, { type: 'setQty', productId: 'p1', qty: 5 }, { base }).log
      log = pushCartOpWithResult(log, { type: 'remove', productId: 'p1' }, { base }).log
      log = pushCartOpWithResult(log, { type: 'add', productId: 'p1' }, { base }).log

      assert.deepEqual(applyCartLog(base, log), [
        { productId: 'p1', qty: 1 },
        { productId: 'p2', qty: 2 },
      ])
    })

    it('remove -> add and setQty(0) -> add reset quantity to 1 regardless of server baseline', () => {
      const base: Line[] = [{ productId: 'p1', qty: 7 }]

      let removeThenAdd = pushCartOp(createEmptyCartLog(), { type: 'remove', productId: 'p1' })
      removeThenAdd = pushCartOp(removeThenAdd, { type: 'add', productId: 'p1' })
      assert.deepEqual(applyCartLog(base, removeThenAdd), [{ productId: 'p1', qty: 1 }])

      let zeroThenAdd = pushCartOp(createEmptyCartLog(), { type: 'setQty', productId: 'p1', qty: 0 })
      zeroThenAdd = pushCartOp(zeroThenAdd, { type: 'add', productId: 'p1' })
      assert.deepEqual(applyCartLog(base, zeroThenAdd), [{ productId: 'p1', qty: 1 }])
    })

    it('add -> clear -> add discards prior remote and local items without resurrection', () => {
      const base: Line[] = [
        { productId: 'remote_1', qty: 4 },
        { productId: 'remote_2', qty: 3 },
      ]
      let log = pushCartOp(createEmptyCartLog(), { type: 'add', productId: 'local_1' })
      log = pushCartOp(log, { type: 'clear' })
      log = pushCartOp(log, { type: 'add', productId: 'local_2' })

      assert.equal(log.hasClear, true)
      assert.equal(log.entries.length, 1)
      assert.deepEqual(applyCartLog(base, log), [{ productId: 'local_2', qty: 1 }])
    })

    it('clear -> add -> remove results in empty bounded log with zero tombstones', () => {
      const base: Line[] = [{ productId: 'remote_1', qty: 5 }]
      let log = pushCartOp(createEmptyCartLog(), { type: 'clear' })
      log = pushCartOp(log, { type: 'add', productId: 'remote_1' })
      log = pushCartOp(log, { type: 'remove', productId: 'remote_1' })

      assert.deepEqual(log, { hasClear: true, entries: [] })
      assert.deepEqual(applyCartLog(base, log), [])

      let wishLog = pushWishOp(createEmptyWishLog(), { type: 'clear' })
      wishLog = pushWishOp(wishLog, { type: 'add', productId: 'w1' })
      wishLog = pushWishOp(wishLog, { type: 'remove', productId: 'w1' })
      assert.deepEqual(wishLog, { hasClear: true, entries: [] })
      assert.deepEqual(applyWishLog(['w1', 'w2'], wishLog), [])
    })

    it('repeated relative adds and wishlist add -> remove -> add -> clear -> add preserve exact order', () => {
      let cartLog = pushCartOp(createEmptyCartLog(), { type: 'add', productId: 'p1' })
      cartLog = pushCartOp(cartLog, { type: 'add', productId: 'p1', delta: 2 })
      assert.deepEqual(applyCartLog([{ productId: 'p1', qty: 3 }], cartLog), [
        { productId: 'p1', qty: 6 },
      ])

      const wishBase = ['w1', 'w2']
      let wishLog = pushWishOp(createEmptyWishLog(), { type: 'add', productId: 'w3' })
      wishLog = pushWishOp(wishLog, { type: 'remove', productId: 'w1' })
      wishLog = pushWishOp(wishLog, { type: 'remove', productId: 'w3' })
      wishLog = pushWishOp(wishLog, { type: 'add', productId: 'w3' })
      assert.deepEqual(applyWishLog(wishBase, wishLog), ['w2', 'w3'])

      wishLog = pushWishOp(wishLog, { type: 'clear' })
      wishLog = pushWishOp(wishLog, { type: 'add', productId: 'w4' })
      assert.deepEqual(applyWishLog(wishBase, wishLog), ['w4'])
    })
  })

  describe('2. Capacity boundaries', () => {
    it('enforces cart 200-item maximum, rejects excess, updates existing, and frees removed slots', () => {
      assert.equal(MAX_CART_LINES, 200)
      const fullBase: Line[] = Array.from({ length: 200 }, (_, i) => ({
        productId: `p_${i + 1}`,
        qty: 1,
      }))

      const overAdd = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'p_201' },
        { base: fullBase }
      )
      assert.equal(overAdd.accepted, false)
      assert.equal(overAdd.reason, 'limit-reached')

      const overSet = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'setQty', productId: 'p_201', qty: 2 },
        { base: fullBase }
      )
      assert.equal(overSet.accepted, false)
      assert.equal(overSet.reason, 'limit-reached')

      const updateExistingQty = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'setQty', productId: 'p_1', qty: 4 },
        { base: fullBase }
      )
      assert.equal(updateExistingQty.accepted, true)

      const incrementExisting = pushCartOpWithResult(
        updateExistingQty.log,
        { type: 'add', productId: 'p_1' },
        { base: fullBase }
      )
      assert.equal(incrementExisting.accepted, true)
      assert.equal(applyCartLogWithMeta(fullBase, incrementExisting.log).lines[0].qty, 5)

      const afterRemove = pushCartOpWithResult(
        incrementExisting.log,
        { type: 'remove', productId: 'p_1' },
        { base: fullBase }
      )
      assert.equal(afterRemove.accepted, true)

      const replacementAdd = pushCartOpWithResult(
        afterRemove.log,
        { type: 'add', productId: 'p_201' },
        { base: fullBase }
      )
      assert.equal(replacementAdd.accepted, true)

      const applied = applyCartLogWithMeta(fullBase, replacementAdd.log)
      assert.equal(applied.lines.length, 200)
      assert.equal(applied.truncatedCount, 0)
      assert.equal(applied.lines.some(item => item.productId === 'p_1'), false)
      assert.equal(applied.lines.some(item => item.productId === 'p_201'), true)
    })

    it('enforces combined base + pending log capacity at 200 cart items', () => {
      const base180: Line[] = Array.from({ length: 180 }, (_, i) => ({
        productId: `b_${i}`,
        qty: 1,
      }))
      let log = createEmptyCartLog()
      for (let i = 0; i < 20; i += 1) {
        const res = pushCartOpWithResult(log, { type: 'add', productId: `n_${i}` }, { base: base180 })
        assert.equal(res.accepted, true)
        log = res.log
      }

      const item201 = pushCartOpWithResult(log, { type: 'add', productId: 'n_20' }, { base: base180 })
      assert.equal(item201.accepted, false)
      assert.equal(item201.reason, 'limit-reached')
      assert.equal(applyCartLog(base180, log).length, 200)
    })

    it('enforces wishlist 500-item maximum, updates existing at cap, and frees removed slots', () => {
      assert.equal(MAX_WISHLIST_IDS, 500)
      const fullWish = Array.from({ length: 500 }, (_, i) => `w_${i + 1}`)

      const overWish = pushWishOpWithResult(
        createEmptyWishLog(),
        { type: 'add', productId: 'w_501' },
        { base: fullWish }
      )
      assert.equal(overWish.accepted, false)
      assert.equal(overWish.reason, 'limit-reached')

      const reAddExisting = pushWishOpWithResult(
        createEmptyWishLog(),
        { type: 'add', productId: 'w_1' },
        { base: fullWish }
      )
      assert.equal(reAddExisting.accepted, true)

      const removed = pushWishOpWithResult(
        createEmptyWishLog(),
        { type: 'remove', productId: 'w_1' },
        { base: fullWish }
      )
      assert.equal(removed.accepted, true)

      const addAfterRemove = pushWishOpWithResult(
        removed.log,
        { type: 'add', productId: 'w_501' },
        { base: fullWish }
      )
      assert.equal(addAfterRemove.accepted, true)

      const applied = applyWishLogWithMeta(fullWish, addAfterRemove.log)
      assert.equal(applied.ids.length, 500)
      assert.equal(applied.truncatedCount, 0)
      assert.equal(applied.ids.includes('w_1'), false)
      assert.equal(applied.ids.includes('w_501'), true)
    })

    it('clamps oversized, negative, fractional, and NaN limits to Firestore ceilings', () => {
      const items260: Line[] = Array.from({ length: 260 }, (_, i) => ({ productId: `p_${i}`, qty: 1 }))
      const wish620 = Array.from({ length: 620 }, (_, i) => `w_${i}`)

      assert.equal(normalizeLines(items260, 500).length, 200)
      assert.equal(clampLines(items260, 500).length, 200)
      assert.equal(applyCartLogWithMeta(items260, createEmptyCartLog(), 500).lines.length, 200)

      assert.equal(normalizeWishlist(wish620, 1000).length, 500)
      assert.equal(clampWishlist(wish620, 1000).length, 500)
      assert.equal(applyWishLogWithMeta(wish620, createEmptyWishLog(), 1000).ids.length, 500)

      assert.equal(normalizeLines(items260, -5).length, 0)
      assert.equal(normalizeLines(items260, Number.NaN).length, 200)
      assert.equal(normalizeLines(items260, 3.9).length, 3)

      assert.equal(normalizeWishlist(wish620, -1).length, 0)
      assert.equal(normalizeWishlist(wish620, Number.NaN).length, 500)
      assert.equal(normalizeWishlist(wish620, 4.9).length, 4)
    })
  })

  describe('3. Tombstone boundaries', () => {
    it('enforces cart tombstone limit 400 separately from 200 active items and allows visible removals', () => {
      assert.equal(MAX_CART_TOMBSTONES, 400)
      const base: Line[] = [{ productId: 'visible_base', qty: 2 }]

      let log = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'visible_log' },
        { base }
      ).log

      for (let i = 1; i <= MAX_CART_TOMBSTONES; i += 1) {
        const res = pushCartOpWithResult(
          log,
          { type: 'remove', productId: `ghost_${i}` },
          { base }
        )
        assert.equal(res.accepted, true)
        log = res.log
      }

      const absentOverLimit = pushCartOpWithResult(
        log,
        { type: 'remove', productId: 'ghost_401' },
        { base }
      )
      assert.equal(absentOverLimit.accepted, false)
      assert.equal(absentOverLimit.reason, 'tombstone-limit-reached')

      // Active additions up to 200 still succeed even with 400 tombstones present
      for (let i = 1; i <= 198; i += 1) {
        const res = pushCartOpWithResult(
          log,
          { type: 'add', productId: `active_${i}` },
          { base }
        )
        assert.equal(res.accepted, true)
        log = res.log
      }
      assert.equal(applyCartLog(base, log).length, 200)

      // Removing visible base and in-log items remains accepted even at tombstone limit
      const removeBase = pushCartOpWithResult(
        log,
        { type: 'remove', productId: 'visible_base' },
        { base }
      )
      assert.equal(removeBase.accepted, true)

      const removeInLog = pushCartOpWithResult(
        removeBase.log,
        { type: 'remove', productId: 'visible_log' },
        { base }
      )
      assert.equal(removeInLog.accepted, true)
      assert.equal(applyCartLog(base, removeInLog.log).length, 198)
    })

    it('enforces wishlist tombstone limit 1000 separately from 500 active items and allows visible removals', () => {
      assert.equal(MAX_WISH_TOMBSTONES, 1000)
      const base = ['w_visible_base']

      let log = pushWishOpWithResult(
        createEmptyWishLog(),
        { type: 'add', productId: 'w_visible_log' },
        { base }
      ).log

      for (let i = 1; i <= MAX_WISH_TOMBSTONES; i += 1) {
        const res = pushWishOpWithResult(
          log,
          { type: 'remove', productId: `w_ghost_${i}` },
          { base }
        )
        assert.equal(res.accepted, true)
        log = res.log
      }

      const absentOverLimit = pushWishOpWithResult(
        log,
        { type: 'remove', productId: 'w_ghost_1001' },
        { base }
      )
      assert.equal(absentOverLimit.accepted, false)
      assert.equal(absentOverLimit.reason, 'tombstone-limit-reached')

      // Active additions up to 500 remain unblocked
      for (let i = 1; i <= 498; i += 1) {
        const res = pushWishOpWithResult(
          log,
          { type: 'add', productId: `w_active_${i}` },
          { base }
        )
        assert.equal(res.accepted, true)
        log = res.log
      }
      assert.equal(applyWishLog(base, log).length, 500)

      const removeBase = pushWishOpWithResult(
        log,
        { type: 'remove', productId: 'w_visible_base' },
        { base }
      )
      assert.equal(removeBase.accepted, true)

      const removeInLog = pushWishOpWithResult(
        removeBase.log,
        { type: 'remove', productId: 'w_visible_log' },
        { base }
      )
      assert.equal(removeInLog.accepted, true)
      assert.equal(applyWishLog(base, removeInLog.log).length, 498)
    })

    it('supports tombstone caps above active caps without applying active ceilings to tombstones', () => {
      let log = createEmptyCartLog()
      for (let i = 0; i < 600; i += 1) {
        const res = pushCartOpWithResult(
          log,
          { type: 'remove', productId: `g_${i}` },
          { maxTombstones: 600 }
        )
        assert.equal(res.accepted, true)
        log = res.log
      }
      const rejected = pushCartOpWithResult(
        log,
        { type: 'remove', productId: 'g_600' },
        { maxTombstones: 600 }
      )
      assert.equal(rejected.accepted, false)
      assert.equal(rejected.reason, 'tombstone-limit-reached')
    })
  })

  describe('4. Overflow metadata and input immutability', () => {
    it('applyCartLogWithMeta and applyWishLogWithMeta report truncatedCount and droppedIds on concurrent expansion', () => {
      const staleBase: Line[] = Array.from({ length: 198 }, (_, i) => ({
        productId: `p_${i + 1}`,
        qty: 1,
      }))
      let cartLog = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'pending_1' },
        { base: staleBase }
      ).log
      cartLog = pushCartOpWithResult(
        cartLog,
        { type: 'add', productId: 'pending_2' },
        { base: staleBase }
      ).log

      const expandedRemote: Line[] = Array.from({ length: 200 }, (_, i) => ({
        productId: `p_${i + 1}`,
        qty: 1,
      }))
      const cartMeta = applyCartLogWithMeta(expandedRemote, cartLog)
      assert.equal(cartMeta.lines.length, 200)
      assert.equal(cartMeta.truncatedCount, 2)
      assert.deepEqual(cartMeta.droppedIds, ['pending_1', 'pending_2'])

      const wishExpanded = Array.from({ length: 500 }, (_, i) => `w_${i + 1}`)
      let wishLog = pushWishOpWithResult(createEmptyWishLog(), {
        type: 'add',
        productId: 'w_pending_1',
      }).log
      wishLog = pushWishOpWithResult(wishLog, { type: 'add', productId: 'w_pending_2' }).log
      const wishMeta = applyWishLogWithMeta(wishExpanded, wishLog)
      assert.equal(wishMeta.ids.length, 500)
      assert.equal(wishMeta.truncatedCount, 2)
      assert.deepEqual(wishMeta.droppedIds, ['w_pending_1', 'w_pending_2'])
    })

    it('detects overflow on already-overflowing baselines without hiding items', () => {
      const base201: Line[] = Array.from({ length: 201 }, (_, i) => ({
        productId: `p_${i + 1}`,
        qty: 1,
      }))
      const add202 = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'p_202' },
        { base: base201 }
      )
      assert.equal(add202.accepted, false)
      assert.equal(add202.reason, 'limit-reached')

      const updateP1 = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'setQty', productId: 'p_1', qty: 4 },
        { base: base201 }
      )
      assert.equal(updateP1.accepted, true)

      const meta = applyCartLogWithMeta(base201, updateP1.log)
      assert.equal(meta.lines.length, 200)
      assert.equal(meta.truncatedCount, 1)
      assert.deepEqual(meta.droppedIds, ['p_201'])

      const wish501 = Array.from({ length: 501 }, (_, i) => `w_${i + 1}`)
      assert.deepEqual(applyWishLogWithMeta(wish501, createEmptyWishLog()).droppedIds, ['w_501'])
    })

    it('mergeLinesWithMeta and mergeWishlistsWithMeta report droppedIds without double-counting', () => {
      const oversizedRemote: Line[] = Array.from({ length: 201 }, (_, i) => ({
        productId: `r_${i}`,
        qty: 1,
      }))
      const localCart: Line[] = [
        { productId: 'r_0', qty: 9 },
        { productId: 'g_1', qty: 2 },
      ]
      const cartMerge = mergeLinesWithMeta(oversizedRemote, localCart)
      assert.equal(cartMerge.lines.length, 200)
      assert.equal(cartMerge.lines[0].qty, 1)
      assert.equal(cartMerge.truncatedCount, 2)
      assert.deepEqual(cartMerge.droppedIds, ['r_200', 'g_1'])
      assert.deepEqual(mergeLines(oversizedRemote, localCart), cartMerge.lines)

      const remoteWish = Array.from({ length: 498 }, (_, i) => `rw_${i}`)
      const localWish = ['rw_0', 'gw_1', 'gw_2', 'gw_3']
      const wishMerge = mergeWishlistsWithMeta(remoteWish, localWish)
      assert.equal(wishMerge.ids.length, 500)
      assert.equal(wishMerge.truncatedCount, 1)
      assert.deepEqual(wishMerge.droppedIds, ['gw_3'])
      assert.deepEqual(mergeWishlists(remoteWish, localWish), wishMerge.ids)
    })

    it('never mutates frozen nested input arrays or log entries', () => {
      const baseLine = Object.freeze({ productId: 'p1', qty: 2 })
      const base = Object.freeze([baseLine])
      const logEntry = Object.freeze({ productId: 'p1', mode: 'relativeAdd' as const, delta: 1 })
      const logEntries = Object.freeze([logEntry])
      const log = Object.freeze({ hasClear: false, entries: logEntries as unknown as CartStateLog['entries'] })

      const res = applyCartLogWithMeta(base, log)
      assert.deepEqual(res.lines, [{ productId: 'p1', qty: 3 }])
      assert.equal(baseLine.qty, 2)

      const remoteWish = Object.freeze(['w1'])
      const localWish = Object.freeze(['w1', 'w2'])
      const wishMerged = mergeWishlistsWithMeta(remoteWish, localWish)
      assert.deepEqual(wishMerged.ids, ['w1', 'w2'])

      const wishEntry = Object.freeze({ productId: 'w1', action: 'remove' as const })
      const wishLog = Object.freeze({
        hasClear: false,
        entries: Object.freeze([wishEntry]) as unknown as WishStateLog['entries'],
      })
      assert.deepEqual(applyWishLogWithMeta(remoteWish, wishLog).ids, [])

      const mergeLogsOut = mergeCartLogsWithResult(log, {
        hasClear: false,
        entries: [{ productId: 'p2', mode: 'relativeAdd', delta: 1 }],
      })
      assert.equal(mergeLogsOut.accepted, true)
      assert.equal(logEntries.length, 1)
    })
  })

  describe('5. Validation, sanitization, and log merging', () => {
    it('rejects NaN, Infinity, -Infinity, non-numbers, blank IDs, and invalid deltas explicitly', () => {
      const base: Line[] = [{ productId: 'a', qty: 3 }]
      const log = createEmptyCartLog()

      for (const badQty of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        '2' as unknown as number,
      ]) {
        const res = pushCartOpWithResult(log, { type: 'setQty', productId: 'a', qty: badQty }, { base })
        assert.equal(res.accepted, false)
        assert.equal(res.reason, 'invalid-op')
        assert.equal(res.log, log)
      }

      for (const badDelta of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        0,
        -1,
        0.9,
      ]) {
        const res = pushCartOpWithResult(
          log,
          { type: 'add', productId: 'a', delta: badDelta },
          { base }
        )
        assert.equal(res.accepted, false)
        assert.equal(res.reason, 'invalid-op')
      }

      const blankCart = pushCartOpWithResult(log, { type: 'add', productId: '   ' })
      assert.equal(blankCart.accepted, false)
      assert.equal(blankCart.reason, 'invalid-op')

      const blankWish = pushWishOpWithResult(createEmptyWishLog(), { type: 'add', productId: ' ' })
      assert.equal(blankWish.accepted, false)
      assert.equal(blankWish.reason, 'invalid-op')

      const fracQty = pushCartOpWithResult(log, { type: 'setQty', productId: 'a', qty: 2.9 }, { base })
      assert.equal(fracQty.accepted, true)
      assert.deepEqual(applyCartLog(base, fracQty.log), [{ productId: 'a', qty: 2 }])

      const fracZero = pushCartOpWithResult(log, { type: 'setQty', productId: 'a', qty: 0.9 }, { base })
      assert.equal(fracZero.accepted, true)
      assert.deepEqual(applyCartLog(base, fracZero.log), [])
    })

    it('enforces strict hasClear === true and filters malformed entries in normalizeCartLog and normalizeWishLog', () => {
      for (const bad of [
        null,
        undefined,
        [],
        'clear',
        { hasClear: 'false', entries: [] },
        { hasClear: 'true', entries: [] },
        { hasClear: 1, entries: [] },
        { hasClear: null, entries: [] },
      ]) {
        assert.equal(normalizeCartLog(bad).hasClear, false)
        assert.equal(normalizeWishLog(bad).hasClear, false)
      }

      const sanitizedCart = normalizeCartLog({
        hasClear: 'false',
        entries: [
          { productId: 'a', mode: 'absoluteQty', qty: Number.NaN },
          { productId: 'b', mode: 'absoluteQty', qty: Number.POSITIVE_INFINITY },
          { productId: 'c', mode: 'relativeAdd', delta: Number.NaN },
          { productId: 'd', mode: 'relativeAdd', delta: 0 },
          { productId: 'e', mode: 'unknown', qty: 1 },
          { productId: ' valid ', mode: 'relativeAdd', delta: 2 },
        ],
      })
      assert.deepEqual(sanitizedCart, {
        hasClear: false,
        entries: [{ productId: 'valid', mode: 'relativeAdd', delta: 2 }],
      })

      // Duplicate IDs in untrusted storage replay sequentially (last op wins)
      const dupAddThenRemove = normalizeCartLog({
        hasClear: false,
        entries: [
          { productId: 'x', mode: 'relativeAdd', delta: 1 },
          { productId: 'x', mode: 'absoluteQty', qty: 0 },
        ],
      })
      assert.deepEqual(applyCartLog([{ productId: 'x', qty: 5 }], dupAddThenRemove), [])

      const dupRemoveThenAdd = normalizeCartLog({
        hasClear: false,
        entries: [
          { productId: 'x', mode: 'absoluteQty', qty: 0 },
          { productId: 'x', mode: 'relativeAdd', delta: 1 },
        ],
      })
      assert.deepEqual(applyCartLog([{ productId: 'x', qty: 5 }], dupRemoveThenAdd), [
        { productId: 'x', qty: 1 },
      ])

      const sanitizedWish = normalizeWishLog({
        hasClear: true,
        entries: [
          { productId: ' ', action: 'add' },
          { productId: 'w_rem', action: 'remove' },
          { productId: ' w1 ', action: 'add' },
        ],
      })
      assert.deepEqual(sanitizedWish, {
        hasClear: true,
        entries: [{ productId: 'w1', action: 'add' }],
      })
    })

    it('merges cart and wishlist logs safely, reports combined overflows, and keeps legacy wrappers aligned', () => {
      // Sanitizes second.hasClear === true instead of raw cloning
      const firstCart = pushCartOp(createEmptyCartLog(), { type: 'add', productId: 'old' })
      const unvalidatedSecond = {
        hasClear: true,
        entries: [
          { productId: '', mode: 'absoluteQty' as const, qty: 1 },
          { productId: 'bad', mode: 'absoluteQty' as const, qty: Number.NaN },
          { productId: 'good_1', mode: 'relativeAdd' as const, delta: 2 },
          { productId: 'good_2', mode: 'absoluteQty' as const, qty: 3 },
        ],
      }
      const clearMerged = mergeCartLogsWithResult(firstCart, unvalidatedSecond, { maxLines: 1 })
      assert.equal(clearMerged.accepted, false)
      assert.equal(clearMerged.droppedCount, 3)
      assert.deepEqual(clearMerged.log, {
        hasClear: true,
        entries: [{ productId: 'good_1', mode: 'absoluteQty', qty: 2 }],
      })
      assert.deepEqual(mergeCartLogs(firstCart, unvalidatedSecond, 1), clearMerged.log)

      // Combining two individually valid logs that exceed tombstone cap reports exact droppedCount
      let tFirst = createEmptyCartLog()
      let tSecond = createEmptyCartLog()
      for (let i = 1; i <= 250; i += 1) {
        tFirst = pushCartOp(tFirst, { type: 'remove', productId: `t1_${i}` })
      }
      for (let i = 1; i <= 200; i += 1) {
        tSecond = pushCartOp(tSecond, { type: 'remove', productId: `t2_${i}` })
      }
      const tombstoneOverflowMerge = mergeCartLogsWithResult(tFirst, tSecond)
      assert.equal(tombstoneOverflowMerge.accepted, false)
      assert.equal(tombstoneOverflowMerge.droppedCount, 50)
      assert.equal(tombstoneOverflowMerge.log.entries.length, MAX_CART_TOMBSTONES)

      // Small custom limits retain tombstones across merges
      let small1 = createEmptyCartLog()
      let small2 = createEmptyCartLog()
      for (let i = 1; i <= 4; i += 1) small1 = pushCartOp(small1, { type: 'remove', productId: `s1_${i}` }, 3)
      for (let i = 1; i <= 4; i += 1) small2 = pushCartOp(small2, { type: 'remove', productId: `s2_${i}` }, 3)
      const smallMerge = mergeCartLogsWithResult(small1, small2, { maxLines: 3 })
      assert.equal(smallMerge.accepted, true)
      assert.equal(smallMerge.droppedCount, 0)
      assert.equal(smallMerge.log.entries.length, 8)

      // Wishlist log merging and overflow count
      let wFirst = createEmptyWishLog()
      let wSecond = createEmptyWishLog()
      for (let i = 1; i <= 600; i += 1) wFirst = pushWishOp(wFirst, { type: 'remove', productId: `w1_${i}` })
      for (let i = 1; i <= 500; i += 1) wSecond = pushWishOp(wSecond, { type: 'remove', productId: `w2_${i}` })
      const wishOverflow = mergeWishLogsWithResult(wFirst, wSecond)
      assert.equal(wishOverflow.accepted, false)
      assert.equal(wishOverflow.droppedCount, 100)
      assert.equal(wishOverflow.log.entries.length, MAX_WISH_TOMBSTONES)
      assert.deepEqual(mergeWishLogs(wFirst, wSecond), wishOverflow.log)

      // Serialization and pending flags
      assert.equal(hasPendingCartOps(createEmptyCartLog()), false)
      assert.equal(hasPendingCartOps(firstCart), true)
      assert.equal(hasPendingWishOps(createEmptyWishLog()), false)
      assert.equal(
        hasPendingWishOps(pushWishOp(createEmptyWishLog(), { type: 'clear' })),
        true
      )
      assert.equal(
        serializeLines(normalizeLines([{ productId: ' a ', qty: 2 }])),
        '[{"productId":"a","qty":2}]'
      )
      assert.equal(serializeWishlist(normalizeWishlist([' w ', 'w'])), '["w"]')
    })

    it('mergeCartLogsWithResult and mergeWishLogsWithResult preserve first.hasClear when second.hasClear is false', () => {
      const cartBase: Line[] = [
        { productId: 'old_1', qty: 3 },
        { productId: 'old_2', qty: 1 },
      ]
      let firstCart = pushCartOp(createEmptyCartLog(), { type: 'clear' }, { base: cartBase })
      firstCart = pushCartOp(firstCart, { type: 'add', productId: 'a' }, { base: cartBase })
      firstCart = pushCartOp(firstCart, { type: 'add', productId: 'a' }, { base: cartBase })
      firstCart = pushCartOp(firstCart, { type: 'add', productId: 'b' }, { base: cartBase })

      let secondCart = pushCartOp(createEmptyCartLog(), { type: 'add', productId: 'c' })
      secondCart = pushCartOp(secondCart, { type: 'remove', productId: 'a' })
      secondCart = pushCartOp(secondCart, { type: 'add', productId: 'b' })

      assert.equal(firstCart.hasClear, true)
      assert.equal(secondCart.hasClear, false)

      const mergedCart = mergeCartLogsWithResult(firstCart, secondCart, { base: cartBase })
      assert.equal(mergedCart.accepted, true)
      assert.equal(mergedCart.droppedCount, 0)
      assert.equal(mergedCart.log.hasClear, true)
      assert.deepEqual(applyCartLog(cartBase, mergedCart.log), [
        { productId: 'b', qty: 2 },
        { productId: 'c', qty: 1 },
      ])

      const wishBase = ['old_1', 'old_2']
      let firstWish = pushWishOp(createEmptyWishLog(), { type: 'clear' }, { base: wishBase })
      firstWish = pushWishOp(firstWish, { type: 'add', productId: 'w1' }, { base: wishBase })
      firstWish = pushWishOp(firstWish, { type: 'add', productId: 'w2' }, { base: wishBase })

      let secondWish = pushWishOp(createEmptyWishLog(), { type: 'remove', productId: 'w1' })
      secondWish = pushWishOp(secondWish, { type: 'add', productId: 'w3' })

      assert.equal(firstWish.hasClear, true)
      assert.equal(secondWish.hasClear, false)

      const mergedWish = mergeWishLogsWithResult(firstWish, secondWish, { base: wishBase })
      assert.equal(mergedWish.accepted, true)
      assert.equal(mergedWish.droppedCount, 0)
      assert.equal(mergedWish.log.hasClear, true)
      assert.deepEqual(applyWishLog(wishBase, mergedWish.log), ['w2', 'w3'])
    })

    it('unique-entry ordering processes removal tombstone before additions when base is full', () => {
      const fullCartBase: Line[] = Array.from({ length: MAX_CART_LINES }, (_, i) => ({
        productId: `c${i}`,
        qty: 1,
      }))
      const rawSecondCart: CartStateLog = {
        hasClear: false,
        entries: [
          { productId: 'c_new', mode: 'relativeAdd', delta: 2 },
          { productId: 'c0', mode: 'absoluteQty', qty: 0 },
        ],
      }

      const normalizedCart = normalizeCartLog(rawSecondCart, MAX_CART_LINES)
      assert.deepEqual(
        normalizedCart.entries.map((entry) => entry.productId),
        ['c0', 'c_new']
      )

      const mergedCart = mergeCartLogsWithResult(createEmptyCartLog(), rawSecondCart, {
        base: fullCartBase,
      })
      assert.equal(mergedCart.accepted, true)
      assert.equal(mergedCart.droppedCount, 0)

      const cartResult = applyCartLogWithMeta(fullCartBase, mergedCart.log)
      assert.equal(cartResult.truncatedCount, 0)
      assert.equal(cartResult.lines.length, MAX_CART_LINES)
      assert.equal(
        cartResult.lines.some((line) => line.productId === 'c0'),
        false
      )
      assert.deepEqual(
        cartResult.lines.find((line) => line.productId === 'c_new'),
        { productId: 'c_new', qty: 2 }
      )

      const fullWishBase = Array.from({ length: MAX_WISHLIST_IDS }, (_, i) => `w${i}`)
      const rawSecondWish: WishStateLog = {
        hasClear: false,
        entries: [
          { productId: 'w_new', action: 'add' },
          { productId: 'w0', action: 'remove' },
        ],
      }

      const normalizedWish = normalizeWishLog(rawSecondWish, MAX_WISHLIST_IDS)
      assert.deepEqual(
        normalizedWish.entries.map((entry) => entry.productId),
        ['w0', 'w_new']
      )

      const mergedWish = mergeWishLogsWithResult(createEmptyWishLog(), rawSecondWish, {
        base: fullWishBase,
      })
      assert.equal(mergedWish.accepted, true)
      assert.equal(mergedWish.droppedCount, 0)

      const wishResult = applyWishLogWithMeta(fullWishBase, mergedWish.log)
      assert.equal(wishResult.truncatedCount, 0)
      assert.equal(wishResult.ids.length, MAX_WISHLIST_IDS)
      assert.equal(wishResult.ids.includes('w0'), false)
      assert.equal(wishResult.ids.includes('w_new'), true)
    })

    it('normalizeWishLog uses sequential fallback when duplicate IDs appear in raw entries', () => {
      const rawAddThenRemove = {
        hasClear: false,
        entries: [
          { productId: 'w1', action: 'add' },
          { productId: 'w2', action: 'add' },
          { productId: 'w1', action: 'remove' },
        ],
      }
      const normalizedRemove = normalizeWishLog(rawAddThenRemove)
      assert.deepEqual(applyWishLog(['w1'], normalizedRemove), ['w2'])
      assert.deepEqual(applyWishLog([], normalizedRemove), ['w2'])

      const rawRemoveThenAdd = {
        hasClear: false,
        entries: [
          { productId: 'w1', action: 'remove' },
          { productId: 'w1', action: 'add' },
        ],
      }
      const normalizedAdd = normalizeWishLog(rawRemoveThenAdd)
      assert.deepEqual(applyWishLog(['w1'], normalizedAdd), ['w1'])
      assert.deepEqual(applyWishLog([], normalizedAdd), ['w1'])
    })

    it('handles negative finite setQty, fractional valid add delta, and zero-capacity rejection', () => {
      const base: Line[] = [{ productId: 'p1', qty: 3 }]

      const negSetQty = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'setQty', productId: 'p1', qty: -2 },
        { base }
      )
      assert.equal(negSetQty.accepted, true)
      assert.deepEqual(applyCartLog(base, negSetQty.log), [])

      const fracAddExisting = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'p1', delta: 1.9 },
        { base }
      )
      assert.equal(fracAddExisting.accepted, true)
      assert.deepEqual(applyCartLog(base, fracAddExisting.log), [{ productId: 'p1', qty: 4 }])

      const fracAddNew = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'p2', delta: 1.9 }
      )
      assert.equal(fracAddNew.accepted, true)
      assert.deepEqual(applyCartLog([], fracAddNew.log), [{ productId: 'p2', qty: 1 }])

      const zeroMaxLinesAdd = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'add', productId: 'p1' },
        { maxLines: 0 }
      )
      assert.equal(zeroMaxLinesAdd.accepted, false)
      assert.equal(zeroMaxLinesAdd.reason, 'limit-reached')

      const zeroMaxLinesSetQty = pushCartOpWithResult(
        createEmptyCartLog(),
        { type: 'setQty', productId: 'p1', qty: 1 },
        { maxLines: 0 }
      )
      assert.equal(zeroMaxLinesSetQty.accepted, false)
      assert.equal(zeroMaxLinesSetQty.reason, 'limit-reached')

      const zeroMaxIds = pushWishOpWithResult(
        createEmptyWishLog(),
        { type: 'add', productId: 'w1' },
        { maxIds: 0 }
      )
      assert.equal(zeroMaxIds.accepted, false)
      assert.equal(zeroMaxIds.reason, 'limit-reached')
    })
  })
})
