// Idempotent, durable order-stock release.
//
// Guarantees (without requiring a transaction-capable replica set):
//  - A line is restored at most once. Each line is claimed atomically before
//    stock is touched; an interrupted "restoring" line is quarantined for
//    manual reconciliation instead of being retried.
//  - Concurrent release requests cannot both restore: the order document is
//    claimed with a compare-and-set token before any line is processed.
//  - Variant products fail closed when the exact variant cannot be resolved.
//  - Legacy orders (no lineId snapshot) are never released automatically.
//
// Limitation: this is at-most-once, not all-or-nothing. If the process dies
// between a stock write and the line-status write, the order becomes
// `partial_blocked` / `needs_review` and must be reconciled manually. Do not
// claim atomicity unless a replica set with transactions is available.

const crypto = require('crypto');
const { hasVariants, variantKeyOf } = require('../utils/variantStock');

const STALE_CLAIM_MS = 10 * 60 * 1000;

function buildRestorationLines(order) {
    return (order.items || []).map(item => ({
        lineId: item.lineId || '',
        productId: item.productId,
        variantId: item.variantId || '',
        variantKey: item.variantKey || variantKeyOf(item.size, item.color, item.sku),
        quantity: Math.max(0, Number(item.quantity) || 0),
        limited: item.limited === true,
        status: 'pending',
        note: ''
    }));
}

function isLegacyOrder(order) {
    const items = order.items || [];
    if (!items.length) return false;
    return items.some(item => !item.lineId);
}

async function syncVariantAggregateStock(Product, productId) {
    const product = await Product.findById(productId).lean();
    if (!product || !Array.isArray(product.variants) || !product.variants.length) return;
    const total = product.variants.reduce(
        (sum, variant) => sum + Math.max(0, Number(variant.stock) || 0),
        0
    );
    await Product.updateOne(
        { _id: productId },
        { $set: { stock: total, inStock: total > 0, soldOut: total <= 0 } }
    );
}

async function restoreLineStock(Product, line) {
    const product = await Product.findById(line.productId);
    if (!product) return { ok: false, note: 'Product no longer exists' };

    const quantity = Math.max(0, Number(line.quantity) || 0);
    if (!quantity) return { ok: true, skipped: true };

    if (hasVariants(product)) {
        // Variant identity must have been snapshotted at order creation. Never
        // guess from size/color if it is missing or no longer matches.
        if (!line.variantId) {
            return { ok: false, note: 'Missing variant snapshot; refusing to guess' };
        }
        const variant = (product.variants || []).find(
            item => String(item._id) === String(line.variantId)
        );
        if (!variant) {
            return { ok: false, note: 'Variant not found on current product' };
        }
        const updated = await Product.updateOne(
            { _id: line.productId, 'variants._id': variant._id },
            { $inc: { 'variants.$.stock': quantity } }
        );
        if (updated.modifiedCount !== 1) {
            return { ok: false, note: 'Variant stock update did not apply' };
        }
        await syncVariantAggregateStock(Product, line.productId);
        return { ok: true };
    }

    if (line.limited) {
        await Product.updateOne(
            { _id: line.productId },
            {
                $inc: { limitedPieces: quantity },
                $set: { limitedAvailable: true, inStock: true, soldOut: false }
            }
        );
        return { ok: true };
    }

    // Clamp totalSold at zero; stock itself can only grow here.
    await Product.updateOne(
        { _id: line.productId },
        [{
            $set: {
                stock: { $add: [{ $ifNull: ['$stock', 0] }, quantity] },
                totalSold: { $max: [0, { $subtract: [{ $ifNull: ['$totalSold', 0] }, quantity] }] },
                inStock: true,
                soldOut: false
            }
        }]
    );
    return { ok: true };
}

async function releaseOrderStock(orderId, options = {}) {
    const Order = options.Order || require('../models/Order');
    const Product = options.Product || require('../models/Product');
    const log = typeof options.log === 'function' ? options.log : async () => {};
    const type = options.type || 'cancel';
    const reason = options.reason || 'Stock released';
    const token = crypto.randomUUID();
    const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);

    const claim = await Order.findOneAndUpdate(
        {
            _id: orderId,
            $or: [
                { 'stockRestoration.state': { $in: ['none', 'partial_blocked', null] } },
                { 'stockRestoration.state': { $exists: false } },
                {
                    'stockRestoration.state': 'in_progress',
                    'stockRestoration.claimedAt': { $lte: staleBefore }
                }
            ]
        },
        {
            $set: {
                'stockRestoration.state': 'in_progress',
                'stockRestoration.claimToken': token,
                'stockRestoration.claimedAt': new Date(),
                'stockRestoration.reason': reason
            }
        },
        { new: true }
    );

    if (!claim) {
        const current = await Order.findById(orderId).select('stockRestoration');
        if (!current) return { ok: false, code: 'not_found' };
        const state = current.stockRestoration?.state || 'none';
        if (state === 'complete') return { ok: true, alreadyReleased: true, state };
        if (state === 'legacy_unverified') return { ok: false, code: 'legacy_unverified', state };
        if (state === 'in_progress') return { ok: false, code: 'in_progress', state };
        return { ok: false, code: 'blocked', state };
    }

    if (isLegacyOrder(claim)) {
        await Order.updateOne(
            { _id: orderId, 'stockRestoration.claimToken': token },
            {
                $set: {
                    'stockRestoration.state': 'legacy_unverified',
                    'stockRestoration.completedAt': new Date()
                },
                $unset: { 'stockRestoration.claimToken': '' }
            }
        );
        return {
            ok: false,
            code: 'legacy_unverified',
            message: 'This order predates line-level snapshots; stock was not released automatically.'
        };
    }

    if (!claim.stockRestoration?.lines?.length) {
        claim.stockRestoration.lines = buildRestorationLines(claim);
        await claim.save();
    }

    const ledger = claim.stockRestoration.lines;
    if (!ledger.length) {
        await Order.updateOne(
            { _id: orderId, 'stockRestoration.claimToken': token },
            {
                $set: {
                    'stockRestoration.state': 'complete',
                    'stockRestoration.completedAt': new Date()
                },
                $unset: { 'stockRestoration.claimToken': '' }
            }
        );
        return { ok: true, released: 0, state: 'complete' };
    }

    let released = 0;
    for (const line of ledger) {
        if (['restored', 'not_applicable', 'needs_review'].includes(line.status)) continue;

        if (line.status === 'restoring') {
            // A previous run was interrupted after claiming this line. Retrying
            // could duplicate stock, so quarantine it instead.
            await Order.updateOne(
                {
                    _id: orderId,
                    'stockRestoration.claimToken': token,
                    'stockRestoration.lines': { $elemMatch: { lineId: line.lineId, status: 'restoring' } }
                },
                { $set: { 'stockRestoration.lines.$[line].status': 'needs_review', 'stockRestoration.lines.$[line].note': 'Interrupted during release; manual reconciliation required' } },
                { arrayFilters: [{ 'line.lineId': line.lineId }] }
            );
            continue;
        }

        if (!line.lineId) {
            await Order.updateOne(
                { _id: orderId, 'stockRestoration.claimToken': token },
                { $set: { 'stockRestoration.lines.$[line].status': 'needs_review', 'stockRestoration.lines.$[line].note': 'Missing line identity' } },
                { arrayFilters: [{ 'line.lineId': line.lineId }] }
            );
            continue;
        }

        // Atomically claim the line (pending -> restoring).
        const lineClaim = await Order.updateOne(
            {
                _id: orderId,
                'stockRestoration.claimToken': token,
                'stockRestoration.lines': { $elemMatch: { lineId: line.lineId, status: 'pending' } }
            },
            { $set: { 'stockRestoration.lines.$[line].status': 'restoring' } },
            { arrayFilters: [{ 'line.lineId': line.lineId }] }
        );
        if (lineClaim.modifiedCount !== 1) continue;

        let outcome;
        try {
            outcome = await restoreLineStock(Product, line);
        } catch (err) {
            outcome = { ok: false, note: err.message };
        }

        if (outcome.ok) {
            await Order.updateOne(
                { _id: orderId, 'stockRestoration.claimToken': token },
                {
                    $set: {
                        'stockRestoration.lines.$[line].status': outcome.skipped ? 'not_applicable' : 'restored',
                        'stockRestoration.lines.$[line].restoredAt': new Date(),
                        'stockRestoration.lines.$[line].note': ''
                    }
                },
                { arrayFilters: [{ 'line.lineId': line.lineId }] }
            );
            if (!outcome.skipped) {
                released += 1;
                await log(line.productId, line.quantity, type, reason, claim.orderNumber);
            }
        } else {
            await Order.updateOne(
                { _id: orderId, 'stockRestoration.claimToken': token },
                {
                    $set: {
                        'stockRestoration.lines.$[line].status': 'needs_review',
                        'stockRestoration.lines.$[line].note': outcome.note || 'Could not resolve stock record'
                    }
                },
                { arrayFilters: [{ 'line.lineId': line.lineId }] }
            );
        }
    }

    const finalOrder = await Order.findById(orderId).select('stockRestoration');
    const finalLines = finalOrder?.stockRestoration?.lines || [];
    const complete = finalLines.every(
        line => line.status === 'restored' || line.status === 'not_applicable'
    );
    const state = complete ? 'complete' : 'partial_blocked';

    await Order.updateOne(
        { _id: orderId, 'stockRestoration.claimToken': token },
        {
            $set: {
                'stockRestoration.state': state,
                ...(complete ? { 'stockRestoration.completedAt': new Date() } : {})
            },
            $unset: { 'stockRestoration.claimToken': '' }
        }
    );

    return { ok: complete, released, state };
}

module.exports = {
    STALE_CLAIM_MS,
    buildRestorationLines,
    isLegacyOrder,
    releaseOrderStock
};
