const mongoose = require('mongoose');

const timelineEventSchema = new mongoose.Schema({
    status: { type: String, required: true },
    note: { type: String, default: '' },
    admin: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now }
}, { _id: false });

const orderItemSchema = new mongoose.Schema({
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    name: String,
    quantity: { type: Number, required: true, min: 1 },
    price: { type: Number, required: true },
    originalPrice: Number,
    discount: { type: Number, default: 0 },
    lineTotal: { type: Number, default: 0 },
    image: { type: String, default: '' },
    size: { type: String, default: '' },
    color: { type: String, default: '' },
    sku: { type: String, default: '' },
    brand: { type: String, default: '' },
    category: { type: String, default: '' },
    // Stable per-line identity captured when the order is created. Required for
    // idempotent stock release; legacy orders (empty lineId) are never auto-released.
    lineId: { type: String, default: '' },
    // Snapshot of the exact variant this line reserved, so later product edits
    // cannot make restoration ambiguous.
    variantId: { type: String, default: '' },
    variantKey: { type: String, default: '' },
    variantSku: { type: String, default: '' },
    // Whether this line reserved limitedPieces rather than regular stock.
    limited: { type: Boolean, default: false }
}, { _id: false });

const stockRestorationLineSchema = new mongoose.Schema({
    lineId: { type: String, default: '' },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    variantId: { type: String, default: '' },
    variantKey: { type: String, default: '' },
    quantity: { type: Number, default: 0, min: 0 },
    limited: { type: Boolean, default: false },
    status: {
        type: String,
        enum: ['pending', 'restoring', 'restored', 'needs_review', 'not_applicable'],
        default: 'pending'
    },
    restoredAt: Date,
    note: { type: String, default: '' }
}, { _id: false });

const stockRestorationSchema = new mongoose.Schema({
    state: {
        type: String,
        enum: ['none', 'in_progress', 'complete', 'partial_blocked', 'legacy_unverified'],
        default: 'none'
    },
    claimToken: { type: String, default: '' },
    claimedAt: Date,
    completedAt: Date,
    reason: { type: String, default: '' },
    lines: { type: [stockRestorationLineSchema], default: [] }
}, { _id: false });

const refundRequestSchema = new mongoose.Schema({
    refundId: { type: String, default: '' },
    amount: { type: Number, default: 0, min: 0 },
    reason: { type: String, default: '' },
    state: {
        type: String,
        enum: ['requested', 'approved', 'processing', 'settled', 'failed', 'cancelled', 'manual_required'],
        default: 'requested'
    },
    provider: { type: String, default: '' },
    providerRefundId: { type: String, default: '' },
    idempotencyKey: { type: String, default: '' },
    evidence: {
        source: { type: String, default: '' },
        reference: { type: String, default: '' },
        providerStatus: { type: String, default: '' },
        capturedAt: Date
    },
    requestedBy: { type: String, default: '' },
    approvedBy: { type: String, default: '' },
    approvedAt: Date,
    settledBy: { type: String, default: '' },
    settledAt: Date,
    note: { type: String, default: '' }
}, { _id: true });

// At-most-once settlement guard. A claim is taken before any provider call so
// two concurrent admins cannot settle the same refund twice.
const refundSettlementSchema = new mongoose.Schema({
    state: {
        type: String,
        enum: ['none', 'processing', 'settled', 'needs_review'],
        default: 'none'
    },
    claimToken: { type: String, default: '' },
    claimedAt: Date,
    completedAt: Date,
    idempotencyKey: { type: String, default: '' },
    method: { type: String, default: '' }
}, { _id: false });

const orderSchema = new mongoose.Schema({
    orderNumber: { type: String, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    email: { type: String, default: '' },
    items: [orderItemSchema],
    shippingAddress: {
        fullName: { type: String, required: true },
        phone: { type: String, required: true },
        email: { type: String, default: '' },
        county: { type: String, default: '' },
        city: { type: String, required: true },
        street: { type: String, default: '' },
        apartment: { type: String, default: '' },
        postalCode: { type: String, default: '' },
        country: { type: String, default: 'Kenya' },
        deliveryInstructions: { type: String, default: '' }
    },
    billingAddress: {
        fullName: { type: String, default: '' },
        phone: { type: String, default: '' },
        email: { type: String, default: '' },
        county: { type: String, default: '' },
        city: { type: String, default: '' },
        street: { type: String, default: '' },
        apartment: { type: String, default: '' },
        postalCode: { type: String, default: '' },
        country: { type: String, default: 'Kenya' }
    },
    deliveryMethod: {
        type: { type: String, enum: ['standard', 'express', 'same-day', 'pickup'], default: 'standard' },
        label: { type: String, default: 'Standard Delivery' },
        fee: { type: Number, default: 0 },
        estimatedDays: { type: String, default: '3-7 business days' },
        provider: { type: String, default: '' }
    },
    subtotal: { type: Number, default: 0 },
    deliveryFee: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    couponCode: { type: String, default: '' },
    couponDiscount: { type: Number, default: 0 },
    giftCardCode: { type: String, default: '' },
    giftCardDiscount: { type: Number, default: 0 },
    loyaltyPointsRedeemed: { type: Number, default: 0 },
    loyaltyDiscount: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    paymentMethod: { type: String, default: 'cash' },
    paymentDetails: {
        transactionId: { type: String, default: '' },
        paymentRef: { type: String, default: '' },
        paidAt: { type: Date },
        paymentStatus: {
            type: String,
            enum: ['pending', 'completed', 'failed', 'refunded', 'partially_refunded'],
            default: 'pending'
        },
        // Sum of settlements that have trusted evidence. Only this amount may
        // drive paymentStatus and the refunded order status.
        refundedAmount: { type: Number, default: 0, min: 0 },
        refundRequests: { type: [refundRequestSchema], default: [] },
        providerResponse: { type: mongoose.Schema.Types.Mixed }
    },
    status: {
        type: String,
        enum: [
            'pending', 'confirmed', 'processing', 'packed',
            'ready-for-dispatch', 'shipped', 'out-for-delivery',
            'delivered', 'cancelled', 'returned', 'refunded'
        ],
        default: 'pending'
    },
    trackingNumber: { type: String, default: '' },
    courier: { type: String, default: '' },
    estDeliveryDate: { type: Date },
    notes: { type: String, default: '' },
    adminNotes: { type: String, default: '' },
    timeline: [timelineEventSchema],
    refundStatus: { type: String, enum: ['none', 'requested', 'approved', 'rejected', 'completed'], default: 'none' },
    refundAmount: { type: Number, default: 0 },
    refundReason: { type: String, default: '' },
    refundDate: { type: Date },
    cancelReason: { type: String, default: '' },
    returnReason: { type: String, default: '' },
    returnDate: { type: Date },
    invoiceUrl: { type: String, default: '' },
    // Durable, idempotent stock-release ledger. See services/stockRelease.js.
    stockRestoration: { type: stockRestorationSchema, default: () => ({}) },
    // Durable refund-settlement guard. See services/refundService.js.
    refundSettlement: { type: refundSettlementSchema, default: () => ({}) }
}, { timestamps: true });

orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ status: 1 });
orderSchema.index({ orderNumber: 1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ 'paymentDetails.paymentStatus': 1 });
orderSchema.index({ 'stockRestoration.state': 1 });
orderSchema.index({ 'stockRestoration.claimToken': 1 });
orderSchema.index({ 'refundSettlement.state': 1 });
orderSchema.index({ 'shippingAddress.fullName': 'text', email: 'text', orderNumber: 'text' });

module.exports = mongoose.model('Order', orderSchema);
