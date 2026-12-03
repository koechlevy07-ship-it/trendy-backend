// Refund policy helpers. Pure functions so they can be unit-tested without a
// database or payment provider.

const PAID_STATUSES = ['completed', 'partially_refunded'];
const PROVIDER_METHODS = ['card', 'stripe'];

function isManualPolicyEnabled(env = process.env) {
    return String(env.ALLOW_MANUAL_REFUND_SETTLEMENT || '').toLowerCase() === 'true';
}

function capturedAmount(order) {
    const payment = order?.paymentDetails || {};
    if (!PAID_STATUSES.includes(payment.paymentStatus)) return 0;
    return Math.max(0, Number(order?.total) || 0);
}

function refundedAmount(order) {
    return Math.max(0, Number(order?.paymentDetails?.refundedAmount) || 0);
}

// Money that can still be refunded. Never negative.
function refundableBalance(order) {
    return Math.max(0, capturedAmount(order) - refundedAmount(order));
}

function validateSettlementEvidence(order, options = {}) {
    const method = String(options.method || '').trim().toLowerCase();
    const evidence = options.evidence || {};
    const manualEnabled = options.manualPolicyEnabled === undefined
        ? isManualPolicyEnabled()
        : Boolean(options.manualPolicyEnabled);

    if (method === 'provider') {
        if (!PROVIDER_METHODS.includes(String(order.paymentMethod || '').toLowerCase())) {
            return {
                ok: false,
                code: 'provider_not_supported',
                message: 'Automated settlement is only available for card/Stripe payments.'
            };
        }
        if (!order.paymentDetails?.transactionId) {
            return {
                ok: false,
                code: 'missing_provider_reference',
                message: 'Stripe payment reference is missing; settlement cannot be verified.'
            };
        }
        return { ok: true, code: 'provider', message: '' };
    }

    if (method === 'manual') {
        if (!manualEnabled) {
            return {
                ok: false,
                code: 'manual_policy_disabled',
                message: 'Manual/offline refund settlement is not approved. Owner must enable a documented policy first.'
            };
        }
        if (!evidence.reference || !String(evidence.reference).trim()) {
            return {
                ok: false,
                code: 'missing_manual_reference',
                message: 'A manual settlement reference (bank transaction ID) is required.'
            };
        }
        return { ok: true, code: 'manual', message: '' };
    }

    return {
        ok: false,
        code: 'unsupported_method',
        message: 'Settlement method must be "provider" or "manual".'
    };
}

function derivePaymentStatus(order, settledTotal) {
    const total = Math.max(0, Number(order?.total) || 0);
    const current = order?.paymentDetails?.paymentStatus || 'pending';
    const settled = Math.max(0, Number(settledTotal) || 0);

    if (settled > 0 && total > 0 && settled >= total) return 'refunded';
    if (settled > 0) return 'partially_refunded';
    if (['refunded', 'partially_refunded'].includes(current)) return 'completed';
    return current;
}

// Whether an administrator may move the order to the "refunded" order status.
function canMarkOrderRefunded(order) {
    return order?.refundStatus === 'completed';
}

module.exports = {
    PAID_STATUSES,
    PROVIDER_METHODS,
    isManualPolicyEnabled,
    capturedAmount,
    refundedAmount,
    refundableBalance,
    validateSettlementEvidence,
    derivePaymentStatus,
    canMarkOrderRefunded
};
