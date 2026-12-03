const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../services/refundPolicy');

const paidOrder = {
    total: 1000,
    paymentMethod: 'card',
    paymentDetails: { paymentStatus: 'completed', transactionId: 'pi_123', refundedAmount: 0 }
};

test('capturedAmount only counts completed/partially_refunded payments', () => {
    assert.equal(policy.capturedAmount(paidOrder), 1000);
    assert.equal(policy.capturedAmount({ total: 1000, paymentDetails: { paymentStatus: 'pending' } }), 0);
    assert.equal(policy.capturedAmount({ total: 1000, paymentDetails: { paymentStatus: 'failed' } }), 0);
});

test('refundableBalance subtracts prior refunds and never goes negative', () => {
    assert.equal(policy.refundableBalance(paidOrder), 1000);
    assert.equal(policy.refundableBalance({
        ...paidOrder,
        paymentDetails: { ...paidOrder.paymentDetails, refundedAmount: 400 }
    }), 600);
    assert.equal(policy.refundableBalance({
        ...paidOrder,
        paymentDetails: { ...paidOrder.paymentDetails, refundedAmount: 5000 }
    }), 0);
});

test('provider settlement requires card/stripe and a transaction reference', () => {
    assert.equal(policy.validateSettlementEvidence(paidOrder, { method: 'provider' }).ok, true);

    assert.equal(policy.validateSettlementEvidence(
        { ...paidOrder, paymentMethod: 'mpesa' }, { method: 'provider' }
    ).code, 'provider_not_supported');

    assert.equal(policy.validateSettlementEvidence(
        { ...paidOrder, paymentDetails: { paymentStatus: 'completed' } }, { method: 'provider' }
    ).code, 'missing_provider_reference');
});

test('manual settlement is disabled unless explicitly enabled and requires a reference', () => {
    assert.equal(policy.validateSettlementEvidence(paidOrder, {
        method: 'manual', manualPolicyEnabled: false, evidence: { reference: 'BANK-1' }
    }).code, 'manual_policy_disabled');

    assert.equal(policy.validateSettlementEvidence(paidOrder, {
        method: 'manual', manualPolicyEnabled: true, evidence: {}
    }).code, 'missing_manual_reference');

    assert.equal(policy.validateSettlementEvidence(paidOrder, {
        method: 'manual', manualPolicyEnabled: true, evidence: { reference: 'BANK-1' }
    }).ok, true);
});

test('unknown settlement method is rejected', () => {
    assert.equal(policy.validateSettlementEvidence(paidOrder, { method: 'cash' }).code, 'unsupported_method');
});

test('derivePaymentStatus distinguishes partial and full refunds', () => {
    assert.equal(policy.derivePaymentStatus({ total: 1000 }, 400), 'partially_refunded');
    assert.equal(policy.derivePaymentStatus({ total: 1000 }, 1000), 'refunded');
    assert.equal(policy.derivePaymentStatus({ total: 1000 }, 0), 'pending');
    assert.equal(policy.derivePaymentStatus({ total: 1000, paymentDetails: { paymentStatus: 'completed' } }, 0), 'completed');
});

test('isManualPolicyEnabled reads the env flag strictly', () => {
    assert.equal(policy.isManualPolicyEnabled({ ALLOW_MANUAL_REFUND_SETTLEMENT: 'true' }), true);
    assert.equal(policy.isManualPolicyEnabled({ ALLOW_MANUAL_REFUND_SETTLEMENT: 'TRUE' }), true);
    assert.equal(policy.isManualPolicyEnabled({ ALLOW_MANUAL_REFUND_SETTLEMENT: '1' }), false);
    assert.equal(policy.isManualPolicyEnabled({}), false);
});

test('canMarkOrderRefunded requires a completed refund', () => {
    assert.equal(policy.canMarkOrderRefunded({ refundStatus: 'completed' }), true);
    assert.equal(policy.canMarkOrderRefunded({ refundStatus: 'approved' }), false);
});
