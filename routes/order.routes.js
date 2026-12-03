const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const Settings = require('../models/Settings');
const Inventory = require('../models/Inventory');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { validate, schemas } = require('../middleware/validate');
const { sendOrderConfirmation, sendAdminNewOrder, sendOrderStatusUpdate } = require('../services/emailService');
const { processMpesaPayment, verifyMpesaPayment } = require('../services/paymentService');
const { hasVariants, resolveVariant, variantKeyOf } = require('../utils/variantStock');
const { releaseOrderStock } = require('../services/stockRelease');
const { settleRefund } = require('../services/refundService');
const refundPolicy = require('../services/refundPolicy');
const { toCsv, ORDER_HEADERS, orderRows } = require('../utils/csv');

function escapeRegex(str) { return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function getEffectiveStock(product) {
    if (product.stock > 0) return product.stock;
    if (product.limitedAvailable && product.limitedPieces > 0) return product.limitedPieces;
    if (product.preOrder) return 999;
    return 0;
}

function stockFor(product, size, color) {
    // Per-variant products require an exact, unambiguous variant. Missing or
    // ambiguous selections are treated as unavailable (fail closed).
    if (hasVariants(product)) {
        const resolved = resolveVariant(product, size, color);
        if (resolved.status !== 'exact') return 0;
        const value = Number(resolved.variant.stock);
        return Number.isFinite(value) ? Math.max(0, value) : 0;
    }
    return getEffectiveStock(product);
}

// Keep the product-level stock field in step with the sum of its variants.
async function syncVariantAggregateStock(productId) {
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

async function logInventoryChange(productId, qty, type, reason, ref = '') {
    try {
        let inv = await Inventory.findOne({ product: productId });
        if (!inv) {
            const product = await Product.findById(productId);
            inv = new Inventory({
                product: productId,
                sku: product?.sku || '',
                quantity: Math.max(0, (product ? getEffectiveStock(product) : 0)),
                reservedQuantity: product?.reservedStock || 0,
                lowStockThreshold: product?.stockThreshold || 5
            });
        }
        const previousQty = inv.quantity;
        const newQty = Math.max(0, previousQty + qty);
        inv.quantity = newQty;
        inv.history.push({ previousQty, newQty, delta: qty, type, reason, reference: ref, admin: 'system' });
        await inv.save();
    } catch (err) { console.error('Inventory sync error:', err.message); }
}

// Atomically deduct stock so it can never go negative. Returns false if there
// is not enough stock left (e.g. a concurrent order took it first).
async function applyStockDeduction({ productId, qty, limited, size, color, variantId }) {
    if (variantId || size || color) {
        const filter = { _id: productId };
        if (variantId) {
            // Snapshot identity is authoritative and cannot drift with edits.
            filter.variants = { $elemMatch: { _id: variantId, stock: { $gte: qty } } };
        } else {
            const exact = value => new RegExp('^' + String(value == null ? '' : value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
            filter.variants = {
                $elemMatch: { size: exact(size), color: exact(color), stock: { $gte: qty } }
            };
        }
        const updated = await Product.findOneAndUpdate(
            filter,
            { $inc: { 'variants.$.stock': -qty, totalSold: qty } },
            { new: true }
        );
        if (!updated) return false;
        await syncVariantAggregateStock(productId);
        return true;
    }
    if (limited) {
        const updated = await Product.findOneAndUpdate(
            { _id: productId, limitedPieces: { $gte: qty } },
            { $inc: { limitedPieces: -qty } },
            { new: true }
        );
        if (!updated) return false;
        if (updated.limitedPieces <= 0) {
            await Product.findByIdAndUpdate(productId, { $set: { limitedAvailable: false, soldOut: true, inStock: false } });
        } else {
            await Product.findByIdAndUpdate(productId, { $set: { inStock: true, soldOut: false } });
        }
        return true;
    }
    const updated = await Product.findOneAndUpdate(
        { _id: productId, stock: { $gte: qty } },
        { $inc: { stock: -qty, totalSold: qty } },
        { new: true }
    );
    if (!updated) return false;
    if (updated.stock <= 0 && !updated.preOrder && !updated.limitedAvailable) {
        await Product.findByIdAndUpdate(productId, { $set: { inStock: false, soldOut: true } });
    } else if (updated.stock > 0) {
        await Product.findByIdAndUpdate(productId, { $set: { inStock: true, soldOut: false } });
    }
    return true;
}

// Restore a deduction that must be rolled back (order creation failed).
async function restoreStockDeduction({ productId, qty, limited, size, color, variantId }, ref = '') {
    if (variantId) {
        await Product.updateOne(
            { _id: productId, 'variants._id': variantId },
            { $inc: { 'variants.$.stock': qty, totalSold: -qty } }
        );
        await syncVariantAggregateStock(productId);
        await logInventoryChange(productId, qty, 'cancel', 'Order placement rolled back', ref);
        return;
    }
    if (size || color) {
        const exact = value => new RegExp('^' + String(value == null ? '' : value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
        await Product.updateOne(
            {
                _id: productId,
                variants: { $elemMatch: { size: exact(size), color: exact(color) } }
            },
            {
                $inc: { 'variants.$.stock': qty, totalSold: -qty }
            }
        );
        await syncVariantAggregateStock(productId);
        await logInventoryChange(productId, qty, 'cancel', 'Order placement rolled back', ref);
        return;
    }
    if (limited) {
        await Product.findByIdAndUpdate(productId, {
            $inc: { limitedPieces: qty },
            $set: { limitedAvailable: true, inStock: true, soldOut: false }
        });
    } else {
        await Product.findByIdAndUpdate(productId, {
            $inc: { stock: qty, totalSold: -qty },
            $set: { inStock: true, soldOut: false }
        });
    }
    await logInventoryChange(productId, qty, 'cancel', 'Order placement rolled back', ref);
}

// Release stock for a cancelled/returned order through the durable ledger.
// Call sites pass the order (not individual items) so concurrent paths share
// one idempotent claim.
async function restoreOrderStock(order, type, reason) {
    return releaseOrderStock(order._id, {
        type,
        reason,
        log: logInventoryChange
    });
}

function generateOrderNumber() {
    const ts = Date.now().toString(36).toUpperCase();
    const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
    return 'TW-' + ts + rand;
}

const validTransitions = {
    'pending': ['confirmed', 'cancelled'],
    'confirmed': ['processing', 'cancelled'],
    'processing': ['packed', 'cancelled'],
    'packed': ['ready-for-dispatch', 'cancelled'],
    'ready-for-dispatch': ['shipped', 'cancelled'],
    'shipped': ['out-for-delivery'],
    'out-for-delivery': ['delivered'],
    'delivered': ['returned'],
    'returned': ['refunded'],
    'cancelled': [],
    'refunded': []
};

function isValidTransition(from, to) {
    if (from === to) return true;
    const allowed = validTransitions[from];
    return allowed && allowed.includes(to);
}

// ============================================================
// GET ROUTES – Static paths before parameterized
// ============================================================

// GET /api/orders/my-orders – user's order list
router.get('/my-orders', authenticateToken, async (req, res) => {
    try {
        const orders = await Order.find({ user: req.user.id })
            .populate('items.productId', 'name images')
            .sort({ createdAt: -1 });
        res.json({ success: true, data: orders });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/shipping-options
router.get('/shipping-options', async (req, res) => {
    try {
        let settings = await Settings.findOne();
        const freeThreshold = settings?.freeDeliveryThreshold || 15000;
        const options = [
            { type: 'standard', label: 'Standard Delivery', fee: 500, estimatedDays: '3-7 business days', provider: 'Courier Service', freeThreshold },
            { type: 'express', label: 'Express Delivery', fee: 1200, estimatedDays: '1-2 business days', provider: 'Express Courier', freeThreshold },
            { type: 'same-day', label: 'Same-Day Delivery', fee: 2000, estimatedDays: 'Today (order before 2PM)', provider: 'SpeedX', freeThreshold },
            { type: 'pickup', label: 'Store Pickup', fee: 0, estimatedDays: 'Ready in 2-4 hours', provider: '' }
        ];
        res.json({ success: true, data: options });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/payment-methods
router.get('/payment-methods', async (req, res) => {
    try {
        const settings = await Settings.findOne();
        const cfg = (settings && settings.storefrontPaymentMethods && typeof settings.storefrontPaymentMethods === 'object') ? settings.storefrontPaymentMethods : {};
        const ALL = [
            { id: 'cash', label: 'Cash on Delivery' },
            { id: 'whatsapp', label: 'WhatsApp Ordering' },
            { id: 'mpesa', label: 'M-Pesa' },
            { id: 'card', label: 'Card Payment' },
            { id: 'bank', label: 'Bank Transfer' }
        ];
        const isEnabled = (v) => (v === 'cash' || v === 'whatsapp') ? cfg[v] !== false : cfg[v] === true;
        const mapped = ALL.filter(m => isEnabled(m.id));
        res.json({ success: true, data: mapped });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/export – CSV export
router.get('/export', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { status, startDate, endDate, paymentStatus, search } = req.query;
        const filter = {};
        if (status && status !== 'all') filter.status = status;
        if (paymentStatus) filter['paymentDetails.paymentStatus'] = paymentStatus;
        if (startDate || endDate) {
            filter.createdAt = {};
            if (startDate) filter.createdAt.$gte = new Date(startDate);
            if (endDate) filter.createdAt.$lte = new Date(endDate);
        }
        if (search) {
            const s = escapeRegex(search);
            filter.$or = [
                { orderNumber: { $regex: s, $options: 'i' } },
                { 'shippingAddress.fullName': { $regex: s, $options: 'i' } },
                { 'shippingAddress.phone': { $regex: s, $options: 'i' } },
                { email: { $regex: s, $options: 'i' } }
            ];
        }
        const orders = await Order.find(filter).populate('user', 'name email').sort({ createdAt: -1 });
        const csv = toCsv(ORDER_HEADERS, orderRows(orders));
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename=orders-${Date.now()}.csv`);
        res.send(csv);
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/admin/statistics – enhanced stats
async function handleOrderStats(req, res) {
    try {
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

        const [
            totalOrders, pendingOrders, confirmedOrders, processingOrders,
            packedOrders, shippedOrders, outForDeliveryOrders, deliveredOrders,
            cancelledOrders, refundedOrders, returnedOrders, todayOrders, monthOrders,
            revenueResult, pendingRevenueResult, ordersByDay, ordersByMonth, revenueByMonth, topProducts, topReturned
        ] = await Promise.all([
            Order.countDocuments(),
            Order.countDocuments({ status: 'pending' }),
            Order.countDocuments({ status: 'confirmed' }),
            Order.countDocuments({ status: 'processing' }),
            Order.countDocuments({ status: 'packed' }),
            Order.countDocuments({ status: 'shipped' }),
            Order.countDocuments({ status: 'out-for-delivery' }),
            Order.countDocuments({ status: 'delivered' }),
            Order.countDocuments({ status: 'cancelled' }),
            Order.countDocuments({ status: 'refunded' }),
            Order.countDocuments({ status: 'returned' }),
            Order.countDocuments({ createdAt: { $gte: todayStart } }),
            Order.countDocuments({ createdAt: { $gte: monthStart } }),
            Order.aggregate([
                {
                    $match: {
                        status: { $nin: ['cancelled', 'refunded'] },
                        'paymentDetails.paymentStatus': { $in: ['completed', 'partially_refunded'] }
                    }
                },
                { $group: { _id: null, total: { $sum: { $subtract: ['$total', { $ifNull: ['$refundAmount', 0] }] } } } }
            ]),
            Order.aggregate([
                {
                    $match: {
                        status: { $nin: ['cancelled', 'refunded'] },
                        'paymentDetails.paymentStatus': 'pending'
                    }
                },
                { $group: { _id: null, total: { $sum: '$total' } } }
            ]),
            Order.aggregate([
                { $match: { createdAt: { $gte: new Date(now.getTime() - 30 * 86400000) } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
                        count: { $sum: 1 },
                        revenue: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $ne: ['$status', 'cancelled'] },
                                            { $ne: ['$status', 'refunded'] },
                                            {
                                                $or: [
                                                    { $eq: ['$paymentDetails.paymentStatus', 'completed'] },
                                                    { $eq: ['$paymentDetails.paymentStatus', 'partially_refunded'] }
                                                ]
                                            }
                                        ]
                                    },
                                    { $subtract: ['$total', { $ifNull: ['$refundAmount', 0] }] },
                                    0
                                ]
                            }
                        }
                    }
                },
                { $sort: { _id: 1 } }
            ]),
            Order.aggregate([
                {
                    $group: {
                        _id: { year: { $year: '$createdAt' }, month: { $month: '$createdAt' } },
                        count: { $sum: 1 },
                        revenue: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $ne: ['$status', 'cancelled'] },
                                            { $ne: ['$status', 'refunded'] },
                                            {
                                                $or: [
                                                    { $eq: ['$paymentDetails.paymentStatus', 'completed'] },
                                                    { $eq: ['$paymentDetails.paymentStatus', 'partially_refunded'] }
                                                ]
                                            }
                                        ]
                                    },
                                    { $subtract: ['$total', { $ifNull: ['$refundAmount', 0] }] },
                                    0
                                ]
                            }
                        }
                    }
                },
                { $sort: { '_id.year': -1, '_id.month': -1 } }
            ]),
            Order.aggregate([
                { $match: { createdAt: { $gte: monthStart }, status: { $nin: ['cancelled', 'refunded'] } } },
                { $unwind: '$items' },
                { $group: { _id: '$items.name', count: { $sum: '$items.quantity' }, revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } } } },
                { $sort: { count: -1 } },
                { $limit: 10 }
            ]),
            Order.aggregate([
                { $match: { status: 'returned' } },
                { $unwind: '$items' },
                { $group: { _id: '$items.name', count: { $sum: '$items.quantity' } } },
                { $sort: { count: -1 } },
                { $limit: 10 }
            ])
        ]);

        const totalRevenue = revenueResult.length > 0 ? revenueResult[0].total : 0;
        const pendingRevenue = pendingRevenueResult.length > 0 ? pendingRevenueResult[0].total : 0;
        const paidOrders = await Order.countDocuments({
            status: { $nin: ['cancelled', 'refunded'] },
            'paymentDetails.paymentStatus': { $in: ['completed', 'partially_refunded'] }
        });
        const avgOrderValue = paidOrders > 0 ? Math.round(totalRevenue / paidOrders) : 0;
        const cancellationRate = totalOrders > 0 ? ((cancelledOrders / totalOrders) * 100).toFixed(1) : 0;
        const refundRate = totalOrders > 0 ? ((refundedOrders / totalOrders) * 100).toFixed(1) : 0;

        res.json({
            success: true,
            data: {
                totalOrders, pendingOrders, confirmedOrders, processingOrders,
                packedOrders, shippedOrders, outForDeliveryOrders, deliveredOrders,
                cancelledOrders, refundedOrders, returnedOrders, todayOrders, monthOrders,
                totalRevenue, pendingRevenue, avgOrderValue, cancellationRate, refundRate,
                ordersByDay, ordersByMonth, revenueByMonth: ordersByMonth,
                topProducts, topReturned
            }
        });
    } catch (err) {
        console.error('Statistics error:', err);
        res.status(500).json({ success: false, message: 'Failed to fetch statistics' });
    }
}
router.get('/admin/statistics', authenticateToken, requireAdmin, handleOrderStats);
router.get('/admin/stats', authenticateToken, requireAdmin, handleOrderStats);

// GET /api/orders/admin/all – all orders (admin)
router.get('/admin/all', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { status, search, sort, page, limit, paymentStatus, startDate, endDate, paymentMethod } = req.query;
        const filter = {};
        if (status && status !== 'all') filter.status = status;
        if (paymentStatus) filter['paymentDetails.paymentStatus'] = paymentStatus;
        if (paymentMethod) filter.paymentMethod = paymentMethod;
        if (startDate || endDate) {
            filter.createdAt = {};
            if (startDate) filter.createdAt.$gte = new Date(startDate);
            if (endDate) filter.createdAt.$lte = new Date(endDate);
        }
        if (search) {
            const s = escapeRegex(search);
            filter.$or = [
                { orderNumber: { $regex: s, $options: 'i' } },
                { 'shippingAddress.fullName': { $regex: s, $options: 'i' } },
                { 'shippingAddress.phone': { $regex: s, $options: 'i' } },
                { email: { $regex: s, $options: 'i' } },
                { 'items.name': { $regex: s, $options: 'i' } },
                { 'items.sku': { $regex: s, $options: 'i' } }
            ];
        }
        let sortOption = { createdAt: -1 };
        if (sort === 'oldest') sortOption = { createdAt: 1 };
        if (sort === 'total-high') sortOption = { total: -1 };
        if (sort === 'total-low') sortOption = { total: 1 };
        if (sort === 'status') sortOption = { status: 1 };

        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.min(200, Math.max(1, parseInt(limit) || 50));

        const [orders, total] = await Promise.all([
            Order.find(filter)
                .populate('user', 'name email')
                .sort(sortOption)
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum),
            Order.countDocuments(filter)
        ]);

        res.json({
            success: true,
            data: orders,
            pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) }
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/admin/:id – single order detail (admin)
router.get('/admin/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const order = await Order.findById(req.params.id).populate('user', 'name email phone');
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/number/:orderNumber – lookup by order number
router.get('/number/:orderNumber', authenticateToken, async (req, res) => {
    try {
        const order = await Order.findOne({ orderNumber: req.params.orderNumber }).populate('items.productId', 'name images');
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.user.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized' });
        }
        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// GET /api/orders/:id – single order (user facing)
router.get('/:id', authenticateToken, async (req, res) => {
    try {
        const order = await Order.findById(req.params.id).populate('items.productId', 'name images slug');
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.user.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized' });
        }
        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// ============================================================
// POST ROUTES
// ============================================================

// POST /api/orders – create order
router.post('/', authenticateToken, validate(schemas.order), async (req, res) => {
    try {
        const {
            items, shippingAddress, billingAddress, deliveryMethod, paymentMethod,
            couponCode, couponDiscount, giftCardCode, giftCardDiscount,
            loyaltyPointsRedeemed, loyaltyDiscount, notes
        } = req.body;
        if (!shippingAddress || !shippingAddress.fullName || !shippingAddress.phone || !shippingAddress.city)
            return res.status(400).json({ success: false, message: 'Shipping address is required' });

        let subtotal = 0;
        const orderItems = [];
        const stockUpdates = [];

        for (const item of items) {
            const product = await Product.findById(item.productId || item.id);
            if (!product) return res.status(400).json({ success: false, message: `Product not found: ${item.productId || item.id}` });
            const qty = item.quantity || 1;

            let variant = null;
            let available;
            if (hasVariants(product)) {
                // Variant products require an exact, unambiguous size+color.
                // Guessing or falling back to a wildcard could reserve stock
                // from the wrong variant, so ambiguous requests are rejected.
                const resolution = resolveVariant(product, item.size, item.color);
                if (resolution.status === 'ambiguous') {
                    return res.status(400).json({
                        success: false,
                        message: `Multiple variants match the selected size and color for "${product.name}". Please choose a different option.`
                    });
                }
                if (resolution.status !== 'exact') {
                    return res.status(400).json({
                        success: false,
                        message: `Please select an available size and color for "${product.name}".`
                    });
                }
                variant = resolution.variant;
                const variantQty = Number(variant.stock);
                available = Number.isFinite(variantQty) ? Math.max(0, variantQty) : 0;
            } else {
                available = stockFor(product, item.size, item.color);
            }

            if (available < qty) {
                return res.status(400).json({ success: false, message: `Insufficient stock for "${product.name}". Available: ${available}, requested: ${qty}` });
            }

            const size = variant ? (variant.size || '') : '';
            const color = variant ? (variant.color || '') : '';
            const variantId = variant ? String(variant._id) : '';
            // Deduct from limitedPieces only when that is the source that
            // stockFor() validated; otherwise deduct the regular stock field.
            const useLimited = !variant && !(Number(product.stock) > 0) && !!product.limitedAvailable;
            if (!product.preOrder) {
                stockUpdates.push({
                    productId: product._id,
                    qty,
                    limited: useLimited,
                    size,
                    color,
                    variantId
                });
            }

            const price = variant && variant.priceOverride !== null && variant.priceOverride !== undefined
                ? Number(variant.priceOverride)
                : (Number(product.price) || 0);
            const img = product.images && product.images.length > 0 ? product.images[0] : '';
            const lineTotal = price * qty;
            subtotal += lineTotal;
            orderItems.push({
                // Stable line identity for the idempotent stock-release ledger.
                lineId: crypto.randomUUID(),
                productId: product._id,
                name: product.name,
                quantity: qty,
                price,
                originalPrice: product.originalPrice || 0,
                discount: 0,
                lineTotal,
                image: img,
                // Canonical variant values from the matched variant, not raw input.
                size,
                color,
                sku: variant?.sku || product.sku || '',
                variantId,
                variantKey: variant ? variantKeyOf(size, color, variant.sku) : '',
                variantSku: variant?.sku || '',
                limited: useLimited,
                brand: product.brand || '',
                category: product.category || ''
            });
        }

        let deliveryFee = 500;
        let deliveryLabel = 'Standard Delivery';
        let deliveryEstimatedDays = '3-7 business days';
        let deliveryProvider = '';
        if (deliveryMethod) {
            if (deliveryMethod.type === 'express') {
                deliveryFee = 1200;
                deliveryLabel = 'Express Delivery';
                deliveryEstimatedDays = '1-2 business days';
                deliveryProvider = 'Express Courier';
            } else if (deliveryMethod.type === 'same-day') {
                deliveryFee = 2000;
                deliveryLabel = 'Same-Day Delivery';
                deliveryEstimatedDays = 'Today';
                deliveryProvider = 'SpeedX';
            } else if (deliveryMethod.type === 'pickup') {
                deliveryFee = 0;
                deliveryLabel = 'Store Pickup';
                deliveryEstimatedDays = 'Ready in 2-4 hours';
                deliveryProvider = '';
            }
        }
        if (subtotal >= 15000 && deliveryMethod?.type !== 'pickup') {
            deliveryFee = 0;
        }

        const couponAmount = Math.max(0, Number(couponDiscount) || 0);
        const giftCardAmount = Math.max(0, Number(giftCardDiscount) || 0);
        const loyaltyAmount = Math.max(0, Number(loyaltyDiscount) || 0);
        const tax = Math.round(subtotal * 0.0);
        const discountAmount = Math.min(subtotal + deliveryFee, couponAmount + giftCardAmount + loyaltyAmount);
        const total = Math.max(0, subtotal + deliveryFee + tax - discountAmount);
        const orderNumber = generateOrderNumber();

        // Reserve stock BEFORE the order is saved so stock can never go negative.
        const appliedStockUpdates = [];
        for (const update of stockUpdates) {
            const ok = await applyStockDeduction(update);
            if (!ok) {
                for (const applied of appliedStockUpdates) await restoreStockDeduction(applied);
                return res.status(409).json({ success: false, message: 'Insufficient stock. Please reduce the quantity or refresh your cart.' });
            }
            await logInventoryChange(update.productId, -update.qty, 'order', 'Order placed', orderNumber);
            appliedStockUpdates.push(update);
        }

        const user = await User.findById(req.user.id).select('name email');

        let order;
        try {
            order = new Order({
                orderNumber,
                user: req.user.id,
                email: shippingAddress.email || (user ? user.email : ''),
                items: orderItems,
                shippingAddress,
                billingAddress: billingAddress || {},
                deliveryMethod: {
                    type: deliveryMethod?.type || 'standard',
                    label: deliveryLabel,
                    fee: deliveryFee,
                    estimatedDays: deliveryEstimatedDays,
                    provider: deliveryProvider
                },
                subtotal,
                deliveryFee,
                tax,
                total,
                paymentMethod: paymentMethod || 'cash',
                couponCode: couponCode || undefined,
                couponDiscount: couponAmount || 0,
                giftCardCode: giftCardCode || undefined,
                giftCardDiscount: giftCardAmount || 0,
                loyaltyPointsRedeemed: Math.max(0, Number(loyaltyPointsRedeemed) || 0),
                loyaltyDiscount: loyaltyAmount || 0,
                discount: discountAmount || 0,
                status: 'pending',
                notes: notes || '',
                timeline: [{ status: 'pending', note: 'Order placed', timestamp: new Date() }],
                paymentDetails: { paymentStatus: paymentMethod === 'cash' ? 'pending' : 'pending' }
            });
            await order.save();
        } catch (err) {
            for (const applied of appliedStockUpdates) await restoreStockDeduction(applied);
            throw err;
        }

        const Cart = require('../models/Cart');
        await Cart.findOneAndUpdate(
            { userId: req.user.id },
            { $set: { items: [], couponCode: '', couponDiscount: 0 } }
        );

        if (user) {
            sendOrderConfirmation(order, user).catch(() => {});
            sendAdminNewOrder(order, user).catch(() => {});
        }

        res.status(201).json({ success: true, data: order });
    } catch (err) {
        console.error('POST /orders error:', err);
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// POST /api/orders/:id/refund-request – request refund
router.post('/:id/refund-request', authenticateToken, async (req, res) => {
    try {
        const { reason } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.user.toString() !== req.user.id)
            return res.status(403).json({ success: false, message: 'Not authorized' });
        if (order.status !== 'delivered')
            return res.status(400).json({ success: false, message: 'Refund only available for delivered orders' });
        if (order.refundStatus !== 'none')
            return res.status(400).json({ success: false, message: 'Refund already requested' });

        order.refundStatus = 'requested';
        order.refundReason = reason || '';
        order.refundAmount = order.total;
        order.timeline.push({ status: order.status, note: `Refund requested: ${reason || 'No reason provided'}`, timestamp: new Date() });
        await order.save();
        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// POST /api/orders/:id/return – process return
router.post('/:id/return', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { reason, note } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.status !== 'delivered')
            return res.status(400).json({ success: false, message: 'Only delivered orders can be returned' });
        if (order.status === 'returned')
            return res.status(400).json({ success: false, message: 'Order already returned' });

        order.status = 'returned';
        order.returnReason = reason || '';
        order.returnDate = new Date();
        order.timeline.push({ status: 'returned', note: note || 'Return processed', admin: req.user?.name || req.user?.email || 'admin', timestamp: new Date() });
        await order.save();

        // Return/cancel are the only paths that restore stock. The ledger
        // claims the order once, so a retried request cannot double-restore.
        const stockRelease = await restoreOrderStock(order, 'return', 'Return processed');
        res.json({ success: true, data: order, stockRelease });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// POST /api/orders/admin/bulk – bulk actions
router.post('/admin/bulk', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { orderIds, action, value, note, courier, trackingNumber } = req.body;
        if (!orderIds || !Array.isArray(orderIds) || !orderIds.length || !action)
            return res.status(400).json({ success: false, message: 'orderIds and action required' });

        const adminName = req.user?.name || req.user?.email || 'admin';
        const results = { updated: 0, errors: [], warnings: [] };

        for (const id of orderIds) {
            try {
                const order = await Order.findById(id);
                if (!order) { results.errors.push({ id, message: 'Not found' }); continue; }
                let release = null;

                if (action === 'update-status') {
                    if (!value || !isValidTransition(order.status, value)) {
                        results.errors.push({ id, message: `Invalid transition: ${order.status} -> ${value}` }); continue;
                    }
                    if (value === 'refunded' && (order.refundStatus !== 'completed' || order.paymentDetails?.paymentStatus !== 'refunded')) {
                        results.errors.push({ id, message: 'Status "refunded" requires a settled refund' }); continue;
                    }
                    const old = order.status;
                    order.status = value;
                    order.timeline.push({ status: value, note: note || `Bulk status update to ${value}`, admin: adminName, timestamp: new Date() });
                    if (value === 'cancelled' && old !== 'cancelled') {
                        release = { type: 'cancel', reason: 'Bulk cancel' };
                    } else if (value === 'returned' && old !== 'returned') {
                        release = { type: 'return', reason: 'Bulk return' };
                    }
                    const user = await User.findById(order.user).select('name email');
                    if (user) sendOrderStatusUpdate(order, user, old).catch(() => {});
                } else if (action === 'mark-shipped') {
                    if (!isValidTransition(order.status, 'shipped')) {
                        results.errors.push({ id, message: `Cannot ship from ${order.status}` }); continue;
                    }
                    const old = order.status;
                    order.status = 'shipped';
                    if (value || courier) order.courier = value || courier;
                    if (note || trackingNumber) order.trackingNumber = note || trackingNumber;
                    order.timeline.push({ status: 'shipped', note: `Marked as shipped${order.courier ? ' via ' + order.courier : ''}${order.trackingNumber ? ' (Tracking: ' + order.trackingNumber + ')' : ''}`, admin: adminName, timestamp: new Date() });
                    const user = await User.findById(order.user).select('name email');
                    if (user) sendOrderStatusUpdate(order, user, old).catch(() => {});
                } else if (action === 'add-tracking') {
                    const tracking = value || note || trackingNumber || '';
                    if (!tracking) { results.errors.push({ id, message: 'Tracking number required' }); continue; }
                    if (courier) order.courier = courier;
                    order.trackingNumber = tracking;
                    order.timeline.push({ status: order.status, note: `Tracking updated: ${tracking}${order.courier ? ' via ' + order.courier : ''}`, admin: adminName, timestamp: new Date() });
                } else if (action === 'cancel') {
                    if (!isValidTransition(order.status, 'cancelled')) {
                        results.errors.push({ id, message: `Cannot cancel ${order.status}` }); continue;
                    }
                    const old = order.status;
                    order.status = 'cancelled';
                    order.cancelReason = note || 'Bulk cancelled';
                    order.timeline.push({ status: 'cancelled', note: note || 'Bulk cancelled', admin: adminName, timestamp: new Date() });
                    release = { type: 'cancel', reason: 'Bulk cancel' };
                } else {
                    results.errors.push({ id, message: `Unknown action: ${action}` }); continue;
                }
                await order.save();
                if (release) {
                    const stockRelease = await restoreOrderStock(order, release.type, release.reason);
                    if (!stockRelease.ok) {
                        results.warnings.push({ id, message: `Stock release needs review (${stockRelease.code || stockRelease.state})` });
                    }
                }
                results.updated++;
            } catch (err) { results.errors.push({ id, message: err.message }); }
        }
        res.json({ success: true, data: results, message: `${results.updated} updated, ${results.errors.length} errors` });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Bulk action failed' });
    }
});

// POST /api/orders/export – JSON export for frontend
router.post('/export', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { status, startDate, endDate, paymentStatus, search, format = 'json' } = req.body;
        const filter = {};
        if (status && status !== 'all') filter.status = status;
        if (paymentStatus) filter['paymentDetails.paymentStatus'] = paymentStatus;
        if (startDate || endDate) {
            filter.createdAt = {};
            if (startDate) filter.createdAt.$gte = new Date(startDate);
            if (endDate) filter.createdAt.$lte = new Date(endDate);
        }
        if (search) {
            const s = escapeRegex(search);
            filter.$or = [
                { orderNumber: { $regex: s, $options: 'i' } },
                { 'shippingAddress.fullName': { $regex: s, $options: 'i' } },
                { email: { $regex: s, $options: 'i' } }
            ];
        }
        const orders = await Order.find(filter).populate('user', 'name email').sort({ createdAt: -1 });

        if (format === 'csv') {
            const csv = toCsv(ORDER_HEADERS, orderRows(orders));
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename=orders-${Date.now()}.csv`);
            return res.send(csv);
        }

        const data = orders.map(o => ({
            orderNumber: o.orderNumber, customer: o.shippingAddress?.fullName || '', email: o.email || o.user?.email || '',
            phone: o.shippingAddress?.phone || '', items: o.items.map(i => ({
                name: i.name, qty: i.quantity, price: i.price,
                size: i.size || '', color: i.color || '', sku: i.sku || i.variantSku || ''
            })),
            subtotal: o.subtotal, deliveryFee: o.deliveryFee, discount: o.discount, total: o.total,
            paymentMethod: o.paymentMethod, paymentStatus: o.paymentDetails?.paymentStatus || 'pending',
            status: o.status, courier: o.courier || '', trackingNumber: o.trackingNumber || '',
            createdAt: o.createdAt, updatedAt: o.updatedAt
        }));
        res.json({ success: true, data, total: data.length });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Export failed' });
    }
});

// ============================================================
// PUT ROUTES
// ============================================================

// PUT /api/orders/:id/cancel – cancel order (customer)
router.put('/:id/cancel', authenticateToken, async (req, res) => {
    try {
        const { reason } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.user.toString() !== req.user.id)
            return res.status(403).json({ success: false, message: 'Not authorized' });
        if (!['pending', 'confirmed'].includes(order.status))
            return res.status(400).json({ success: false, message: 'Order cannot be cancelled at this stage' });

        order.status = 'cancelled';
        order.cancelReason = reason || '';
        order.timeline.push({ status: 'cancelled', note: reason || 'Cancelled by customer', timestamp: new Date() });
        await order.save();

        const stockRelease = await restoreOrderStock(order, 'cancel', 'Order cancelled by customer');

        res.json({ success: true, data: order, stockRelease });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// PUT /api/orders/:id/status – update order status (admin)
router.put('/:id/status', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { status, note, trackingNumber, courier, estDeliveryDate } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        const oldStatus = order.status;
        const statusChanged = Boolean(status && status !== oldStatus);
        let stockRelease = null;

        if (statusChanged) {
            if (!isValidTransition(oldStatus, status)) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot transition from "${oldStatus}" to "${status}". Allowed: ${(validTransitions[oldStatus] || []).join(', ') || 'none'}`
                });
            }
            // The refunded order status is reserved for settled refunds. It
            // cannot be reached by a plain status edit or bulk action.
            if (status === 'refunded' && (order.refundStatus !== 'completed' || order.paymentDetails?.paymentStatus !== 'refunded')) {
                return res.status(400).json({ success: false, message: 'Status "refunded" requires a settled refund.' });
            }
            const adminName = req.user?.name || req.user?.email || 'admin';
            order.status = status;
            order.timeline.push({ status, note: note || `Status updated to ${status}`, admin: adminName, timestamp: new Date() });
        }

        if (trackingNumber !== undefined) order.trackingNumber = trackingNumber;
        if (courier !== undefined) order.courier = courier;
        if (estDeliveryDate !== undefined) order.estDeliveryDate = estDeliveryDate ? new Date(estDeliveryDate) : null;
        if (note !== undefined && !status) {
            order.adminNotes = note;
            order.timeline.push({ status: order.status, note: `Admin note: ${note}`, admin: req.user?.name || req.user?.email || 'admin', timestamp: new Date() });
        }
        await order.save();

        if (statusChanged) {
            if (status === 'cancelled') {
                stockRelease = await restoreOrderStock(order, 'cancel', 'Order cancelled by admin');
            } else if (status === 'returned') {
                stockRelease = await restoreOrderStock(order, 'return', 'Order returned');
            }
            const user = await User.findById(order.user).select('name email');
            if (user) sendOrderStatusUpdate(order, user, oldStatus).catch(() => {});
        }

        res.json({ success: true, data: order, stockRelease });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// PUT /api/orders/:id/payment – update payment status
router.put('/:id/payment', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { paymentStatus, transactionId, paymentRef, paidAt } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

        const currentPaymentStatus = order.paymentDetails?.paymentStatus || 'pending';
        if (['refunded', 'partially_refunded'].includes(currentPaymentStatus) || order.refundStatus === 'completed') {
            return res.status(409).json({
                success: false,
                message: 'Refunded payments can only be changed through refund settlement.'
            });
        }

        // Refunded states are derived from settlement evidence, never typed in.
        const validStatuses = ['pending', 'completed', 'failed'];
        if (paymentStatus && ['refunded', 'partially_refunded'].includes(paymentStatus)) {
            return res.status(400).json({ success: false, message: 'Refunded payment status is set by refund settlement only.' });
        }
        if (paymentStatus && !validStatuses.includes(paymentStatus))
            return res.status(400).json({ success: false, message: 'Invalid payment status' });

        if (paymentStatus) order.paymentDetails.paymentStatus = paymentStatus;
        if (transactionId) order.paymentDetails.transactionId = transactionId;
        if (paymentRef) order.paymentDetails.paymentRef = paymentRef;
        if (paidAt) order.paymentDetails.paidAt = new Date(paidAt);
        if (paymentStatus === 'completed' && !order.paymentDetails.paidAt) order.paymentDetails.paidAt = new Date();

        order.timeline.push({
            status: order.status,
            note: `Payment status updated to ${paymentStatus || order.paymentDetails.paymentStatus}${transactionId ? ` (TX: ${transactionId})` : ''}`,
            admin: req.user?.name || req.user?.email || 'admin',
            timestamp: new Date()
        });
        await order.save();
        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// PUT /api/orders/:id/tracking – update tracking number and courier
router.put('/:id/tracking', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { trackingNumber, courier, estDeliveryDate } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

        if (trackingNumber !== undefined) order.trackingNumber = trackingNumber;
        if (courier !== undefined) order.courier = courier;
        if (estDeliveryDate !== undefined) order.estDeliveryDate = new Date(estDeliveryDate);

        order.timeline.push({
            status: order.status,
            note: `Shipping updated: ${courier || order.courier} ${trackingNumber ? `(${trackingNumber})` : ''}${estDeliveryDate ? ` ETA: ${new Date(estDeliveryDate).toLocaleDateString()}` : ''}`,
            admin: req.user?.name || req.user?.email || 'admin',
            timestamp: new Date()
        });
        await order.save();
        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// PUT /api/orders/:id/refund – approve or reject a refund request (admin)
// Settlement is a separate, evidence-backed step. Approval never moves money.
router.put('/:id/refund', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { refundStatus, refundAmount, note } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

        if (!['approved', 'rejected'].includes(refundStatus)) {
            return res.status(400).json({
                success: false,
                message: 'Use this endpoint to approve or reject a refund. Completion requires POST /:id/refund/settle with provider or manual evidence.'
            });
        }

        const oldRefundStatus = order.refundStatus || 'none';
        if (oldRefundStatus === refundStatus) {
            return res.json({ success: true, data: order, message: `Refund already ${refundStatus}.` });
        }

        const allowedRefundTransitions = {
            none: ['approved', 'rejected'],
            requested: ['approved', 'rejected'],
            rejected: ['approved'],
            approved: ['rejected'],
            completed: []
        };
        if (!allowedRefundTransitions[oldRefundStatus]?.includes(refundStatus)) {
            return res.status(400).json({ success: false, message: `Cannot change refund from "${oldRefundStatus}" to "${refundStatus}"` });
        }

        if (refundStatus === 'approved') {
            if (!['delivered', 'returned'].includes(order.status)) {
                return res.status(400).json({ success: false, message: 'A refund can only be approved after delivery or return.' });
            }

            const balance = refundPolicy.refundableBalance(order);
            if (balance <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'No captured payment is available to refund. Mark the payment as completed first.'
                });
            }

            const amount = refundAmount === undefined || refundAmount === null
                ? (Number(order.refundAmount) > 0 ? Number(order.refundAmount) : balance)
                : Number(refundAmount);
            if (!Number.isFinite(amount) || amount <= 0 || amount > balance) {
                return res.status(400).json({ success: false, message: `Refund amount must be between 1 and ${balance}.` });
            }

            order.refundStatus = 'approved';
            order.refundAmount = amount;
            order.refundDate = new Date();
            order.timeline.push({
                status: order.status,
                note: `Refund approved${note ? ': ' + note : ''}`,
                admin: req.user?.name || req.user?.email || 'admin',
                timestamp: new Date()
            });
        } else {
            order.refundStatus = 'rejected';
            order.timeline.push({
                status: order.status,
                note: `Refund rejected${note ? ': ' + note : ''}`,
                admin: req.user?.name || req.user?.email || 'admin',
                timestamp: new Date()
            });
        }

        await order.save();

        const user = await User.findById(order.user).select('name email');
        if (user && refundStatus === 'approved') {
            sendOrderStatusUpdate(order, user, '').catch(() => {});
        }

        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// POST /api/orders/:id/refund/settle – settle an approved refund with evidence.
// Provider settlement is only attempted for card/Stripe payments. Manual/offline
// settlement is disabled unless the owner enables an explicit policy.
router.post('/:id/refund/settle', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const { method, amount, evidence, idempotencyKey, note } = req.body;
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

        const result = await settleRefund(order, {
            method: method || 'provider',
            amount,
            evidence: evidence && typeof evidence === 'object' ? evidence : {},
            idempotencyKey: idempotencyKey ? String(idempotencyKey) : '',
            note: note || '',
            actor: req.user?.name || req.user?.email || 'admin'
        });

        if (!result.ok) {
            const clientError = [
                'not_approved', 'invalid_amount', 'unsupported_method',
                'manual_policy_disabled', 'missing_manual_reference',
                'provider_not_supported', 'missing_provider_reference'
            ].includes(result.code);
            return res.status(clientError ? 400 : 409).json({
                success: false,
                code: result.code || 'settlement_failed',
                message: result.message || 'Refund settlement failed.'
            });
        }

        const updated = await Order.findById(order._id);
        res.json({ success: true, data: updated, settlement: result });
    } catch (err) {
        console.error('POST /:id/refund/settle error:', err);
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// PUT /api/orders/:id – generic order update (admin)
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const allowedFields = ['shippingAddress', 'billingAddress', 'notes', 'adminNotes', 'courier', 'trackingNumber', 'estDeliveryDate'];
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

        for (const field of allowedFields) {
            if (req.body[field] !== undefined) {
                if (typeof req.body[field] === 'object' && !Array.isArray(req.body[field])) {
                    Object.assign(order[field], req.body[field]);
                } else {
                    order[field] = req.body[field];
                }
            }
        }

        if (req.body.note) {
            order.timeline.push({ status: order.status, note: req.body.note, admin: req.user?.name || req.user?.email || 'admin', timestamp: new Date() });
        }
        await order.save();

        res.json({ success: true, data: order });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// DELETE /api/orders/:id – permanently delete a terminal order (admin)
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (!['cancelled', 'refunded'].includes(order.status)) {
            return res.status(400).json({ success: false, message: 'Only cancelled or refunded orders can be deleted' });
        }
        await Order.deleteOne({ _id: order._id });
        res.json({ success: true, message: 'Order deleted', data: { id: order._id, orderNumber: order.orderNumber } });
    } catch (err) {
        console.error('DELETE /orders/:id error:', err);
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// ============================================================
// M-Pesa Payment Routes
// ============================================================

// POST /api/orders/:id/pay-mpesa – initiate M-Pesa STK Push
router.post('/:id/pay-mpesa', authenticateToken, async (req, res) => {
    try {
        const { phoneNumber } = req.body;
        if (!phoneNumber) {
            return res.status(400).json({ success: false, message: 'Phone number is required' });
        }
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.user.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized' });
        }
        if (['refunded', 'partially_refunded'].includes(order.paymentDetails?.paymentStatus) || order.refundStatus === 'completed') {
            return res.status(409).json({ success: false, message: 'This order has already been refunded.' });
        }
        if (order.status !== 'pending') {
            return res.status(409).json({ success: false, message: `Order is "${order.status}" — cannot be paid` });
        }

        const result = await processMpesaPayment({
            phoneNumber,
            amount: order.total,
            accountReference: order.orderNumber,
            transactionDesc: `Payment for order ${order.orderNumber}`
        });

        if (result.success) {
            order.paymentDetails = order.paymentDetails || {};
            order.paymentDetails.checkoutRequestId = result.checkoutRequestId;
            order.paymentDetails.merchantRequestId = result.merchantRequestId;
            order.paymentDetails.paymentStatus = 'pending';
            order.timeline.push({ status: order.status, note: 'M-Pesa STK Push sent', timestamp: new Date() });
            await order.save();

            return res.status(202).json({
                success: true,
                message: result.customerMessage || 'Payment prompt sent. Check your phone for the M-Pesa PIN prompt.',
                checkoutRequestId: result.checkoutRequestId
            });
        } else {
            return res.status(400).json({
                success: false,
                message: result.error || 'M-Pesa payment initiation failed'
            });
        }
    } catch (err) {
        console.error('POST /:id/pay-mpesa error:', err);
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

// POST /api/orders/:id/verify-payment – check M-Pesa payment status
router.post('/:id/verify-payment', authenticateToken, async (req, res) => {
    try {
        const order = await Order.findById(req.params.id);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
        if (order.user.toString() !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized' });
        }
        if (['refunded', 'partially_refunded'].includes(order.paymentDetails?.paymentStatus) || order.refundStatus === 'completed') {
            return res.status(409).json({ success: false, message: 'This order has already been refunded.' });
        }

        const checkoutRequestId = order.paymentDetails?.checkoutRequestId;
        if (!checkoutRequestId) {
            return res.status(400).json({ success: false, message: 'No pending M-Pesa transaction found' });
        }

        const result = await verifyMpesaPayment(checkoutRequestId);

        if (result.success) {
            order.paymentDetails.paymentStatus = 'completed';
            order.paymentDetails.paidAt = new Date();
            order.paymentDetails.transactionId = checkoutRequestId;
            order.timeline.push({ status: order.status, note: 'M-Pesa payment confirmed', timestamp: new Date() });
            await order.save();

            return res.json({ success: true, data: { status: 'completed' } });
        } else if (result.pending) {
            return res.json({ success: true, data: { status: 'pending' } });
        } else {
            return res.json({ success: true, data: { status: 'failed', message: result.error } });
        }
    } catch (err) {
        console.error('POST /:id/verify-payment error:', err);
        res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

module.exports = router;
