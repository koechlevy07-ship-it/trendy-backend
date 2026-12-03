// Refund settlement orchestration.
//
// Approval and settlement are separate: only this module may advance a refund
// to "completed" and change paymentStatus to a refunded value.
//
// At-most-once guarantee (no replica-set transactions required):
//  - The order is claimed with a compare-and-set token before any provider call.
//  - A concurrent or repeated settlement cannot enter the provider call.
//  - An interrupted claim is quarantined as `needs_review`; it is never retried
//    automatically, because we cannot know whether the provider call landed.
//  - Provider retries after a *definite* failure reuse the same idempotency key.
//  - Manual/offline settlement is disabled unless the owner enables it.
//
// Limitation: this is at-most-once, not all-or-nothing. Reconciliation of a
// `needs_review` refund is a manual operator step.

const crypto = require('crypto');
const policy = require('./refundPolicy');

const SETTLEMENT_CLAIM_MS = 10 * 60 * 1000;

function findRequest(order, idempotencyKey) {
    if (!idempotencyKey) return null;
    return (order.paymentDetails?.refundRequests || []).find(
        request => request.idempotencyKey && request.idempotencyKey === idempotencyKey
    ) || null;
}

function defaultIdempotencyKey(order, amount) {
    const basis = order.refundDate
        ? new Date(order.refundDate).toISOString()
        : (order.updatedAt ? new Date(order.updatedAt).toISOString() : '');
    return `refund:${order._id}:${basis}:${Number(amount).toFixed(2)}`;
}

async function releaseClaim(Order, orderId, token) {
    await Order.updateOne(
        { _id: orderId, 'refundSettlement.claimToken': token },
        {
            $set: {
                'refundSettlement.state': 'none',
                'refundSettlement.method': '',
                'refundSettlement.idempotencyKey': ''
            },
            $unset: { 'refundSettlement.claimToken': '' }
        }
    );
}

async function claimSettlement(order, { idempotencyKey, method }) {
    const Order = require('../models/Order');
    const token = crypto.randomUUID();
    const now = new Date();

    const claimed = await Order.findOneAndUpdate(
        {
            _id: order._id,
            refundStatus: 'approved',
            $or: [
                { 'refundSettlement.state': { $in: ['none', null] } },
                { 'refundSettlement.state': { $exists: false } }
            ]
        },
        {
            $set: {
                'refundSettlement.state': 'processing',
                'refundSettlement.claimToken': token,
                'refundSettlement.claimedAt': now,
                'refundSettlement.idempotencyKey': idempotencyKey,
                'refundSettlement.method': method
            }
        },
        { new: true }
    );

    if (claimed) return { ok: true, claimed, token };

    const current = await Order.findById(order._id);
    if (!current) return { ok: false, code: 'not_found', message: 'Order not found.' };

    if (current.refundStatus === 'completed') {
        const existing = findRequest(current, idempotencyKey);
        return {
            ok: true,
            duplicate: true,
            message: existing ? 'Settlement already recorded.' : 'Refund is already settled.'
        };
    }
    if (current.refundStatus !== 'approved') {
        return { ok: false, code: 'not_approved', message: 'Approve the refund before settling it.' };
    }

    const state = current.refundSettlement?.state || 'none';
    if (state === 'processing') {
        const staleBefore = new Date(Date.now() - SETTLEMENT_CLAIM_MS);
        const claimedAt = current.refundSettlement?.claimedAt
            ? new Date(current.refundSettlement.claimedAt)
            : new Date(0);
        if (claimedAt <= staleBefore) {
            // The previous settlement was interrupted. Its provider outcome is
            // unknown, so quarantine it instead of risking a second refund.
            await Order.updateOne(
                {
                    _id: order._id,
                    'refundSettlement.claimToken': current.refundSettlement.claimToken
                },
                {
                    $set: { 'refundSettlement.state': 'needs_review' },
                    $unset: { 'refundSettlement.claimToken': '' }
                }
            );
            return {
                ok: false,
                code: 'settlement_needs_review',
                message: 'A previous settlement was interrupted. Reconcile the provider record before retrying.'
            };
        }
        return { ok: false, code: 'settlement_in_progress', message: 'A settlement is already in progress.' };
    }
    if (state === 'needs_review') {
        return {
            ok: false,
            code: 'settlement_needs_review',
            message: 'This refund needs manual reconciliation before it can be settled.'
        };
    }

    return { ok: false, code: 'settlement_blocked', message: 'Refund settlement is not available in the current state.' };
}

async function settleRefund(order, options = {}) {
    const method = String(options.method || 'provider').trim().toLowerCase();
    const evidence = options.evidence && typeof options.evidence === 'object' ? options.evidence : {};
    const actor = options.actor || 'admin';
    const note = options.note || '';

    if (order.refundStatus === 'completed') {
        return { ok: true, duplicate: true, message: 'Refund is already settled.' };
    }
    if (order.refundStatus !== 'approved') {
        return { ok: false, code: 'not_approved', message: 'Approve the refund before settling it.' };
    }

    const Order = require('../models/Order');
    const balanceBefore = policy.refundableBalance(order);
    const requestedAmount = options.amount === undefined || options.amount === null
        ? (Number(order.refundAmount) > 0 ? Number(order.refundAmount) : balanceBefore)
        : Number(options.amount);
    const idempotencyKey = options.idempotencyKey
        ? String(options.idempotencyKey)
        : defaultIdempotencyKey(order, requestedAmount);

    const claim = await claimSettlement(order, { idempotencyKey, method });
    if (!claim.ok) return claim;
    if (claim.duplicate) {
        return {
            ok: true,
            duplicate: true,
            message: claim.message,
            paymentStatus: order.paymentDetails?.paymentStatus
        };
    }

    const claimed = claim.claimed;
    const token = claim.token;

    const balance = policy.refundableBalance(claimed);
    const amount = options.amount === undefined || options.amount === null
        ? (Number(claimed.refundAmount) > 0 ? Number(claimed.refundAmount) : balance)
        : Number(options.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
        await releaseClaim(Order, claimed._id, token);
        return { ok: false, code: 'invalid_amount', message: 'Refund amount must be greater than zero.' };
    }
    if (amount > balance) {
        await releaseClaim(Order, claimed._id, token);
        return { ok: false, code: 'over_refund', message: `Refund exceeds the refundable balance of ${balance}.` };
    }

    const check = policy.validateSettlementEvidence(claimed, {
        method,
        evidence,
        manualPolicyEnabled: options.manualPolicyEnabled
    });
    if (!check.ok) {
        await releaseClaim(Order, claimed._id, token);
        return { ok: false, code: check.code, message: check.message };
    }

    claimed.paymentDetails = claimed.paymentDetails || {};
    claimed.paymentDetails.refundRequests = claimed.paymentDetails.refundRequests || [];
    claimed.timeline = claimed.timeline || [];

    const baseRequest = {
        refundId: crypto.randomUUID(),
        amount,
        reason: claimed.refundReason || '',
        state: 'processing',
        provider: method === 'provider' ? 'stripe' : 'manual',
        idempotencyKey,
        evidence: {
            source: method === 'provider' ? 'provider' : 'manual',
            reference: evidence.reference || '',
            providerStatus: '',
            capturedAt: null
        },
        requestedBy: claimed.email || '',
        approvedBy: actor,
        approvedAt: claimed.refundDate || new Date(),
        settledBy: '',
        settledAt: null,
        note
    };

    if (method === 'provider') {
        // Lazy require keeps this module importable by dependency-free tests.
        const paymentService = require('./paymentService');
        const result = await paymentService.processStripeRefund(
            claimed.paymentDetails.transactionId,
            amount,
            'requested_by_customer',
            { idempotencyKey }
        );

        if (!result.success) {
            claimed.paymentDetails.refundRequests.push({
                ...baseRequest,
                state: 'failed',
                note: result.error || 'Provider settlement failed'
            });
            claimed.refundSettlement.state = 'none';
            claimed.refundSettlement.claimToken = '';
            claimed.timeline.push({
                status: claimed.status,
                note: `Refund settlement failed: ${result.error || 'provider error'}`,
                admin: actor,
                timestamp: new Date()
            });
            await claimed.save();
            return { ok: false, code: 'provider_failed', message: result.error || 'Provider settlement failed.' };
        }

        baseRequest.providerRefundId = result.refundId || '';
        baseRequest.evidence.reference = result.refundId || '';
        baseRequest.evidence.providerStatus = result.status || '';

        if (result.status !== 'succeeded') {
            // Pending provider refunds are not settled money yet and must not
            // be retried automatically.
            claimed.paymentDetails.refundRequests.push({ ...baseRequest, state: 'processing' });
            claimed.refundSettlement.state = 'needs_review';
            claimed.refundSettlement.claimToken = '';
            claimed.refundSettlement.completedAt = new Date();
            claimed.timeline.push({
                status: claimed.status,
                note: `Refund submitted to provider (status: ${result.status || 'pending'}); manual reconciliation required`,
                admin: actor,
                timestamp: new Date()
            });
            await claimed.save();
            return { ok: false, code: 'provider_pending', message: 'Provider has not confirmed settlement yet.' };
        }
    }

    // Trusted evidence reached: apply the settlement exactly once.
    const settledAt = new Date();
    claimed.paymentDetails.refundRequests.push({
        ...baseRequest,
        state: 'settled',
        settledBy: actor,
        settledAt,
        evidence: {
            ...baseRequest.evidence,
            reference: baseRequest.evidence.reference || evidence.reference || '',
            capturedAt: settledAt
        }
    });

    const totalRefunded = policy.refundedAmount(claimed) + amount;
    claimed.paymentDetails.refundedAmount = totalRefunded;
    claimed.paymentDetails.paymentStatus = policy.derivePaymentStatus(claimed, totalRefunded);
    claimed.refundStatus = 'completed';
    claimed.refundAmount = amount;
    claimed.refundDate = settledAt;

    const fullyRefunded = claimed.paymentDetails.paymentStatus === 'refunded';
    if (fullyRefunded) claimed.status = 'refunded';

    claimed.refundSettlement.state = 'settled';
    claimed.refundSettlement.claimToken = '';
    claimed.refundSettlement.completedAt = settledAt;

    claimed.timeline.push({
        status: claimed.status,
        note: `Refund settled via ${baseRequest.provider}${note ? ': ' + note : ''}`,
        admin: actor,
        timestamp: settledAt
    });

    await claimed.save();
    return {
        ok: true,
        settled: true,
        amount,
        paymentStatus: claimed.paymentDetails.paymentStatus,
        idempotencyKey
    };
}

module.exports = {
    SETTLEMENT_CLAIM_MS,
    findRequest,
    defaultIdempotencyKey,
    settleRefund
};
