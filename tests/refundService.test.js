const test = require('node:test');
const assert = require('node:assert/strict');
const { findRequest, defaultIdempotencyKey, SETTLEMENT_CLAIM_MS } = require('../services/refundService');

test('findRequest returns a matching refund request by idempotency key', () => {
    const order = {
        paymentDetails: {
            refundRequests: [
                { idempotencyKey: 'a', amount: 100 },
                { idempotencyKey: 'b', amount: 200 }
            ]
        }
    };
    assert.equal(findRequest(order, 'b').amount, 200);
    assert.equal(findRequest(order, 'missing'), null);
    assert.equal(findRequest(order, ''), null);
    assert.equal(findRequest({}, 'a'), null);
});

test('defaultIdempotencyKey is stable for the same refund date and amount', () => {
    const order = {
        _id: 'order1',
        refundDate: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z'
    };
    const a = defaultIdempotencyKey(order, 1000);
    const b = defaultIdempotencyKey(order, 1000);
    const c = defaultIdempotencyKey(order, 1001);
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.match(a, /^refund:order1:/);
});

test('defaultIdempotencyKey falls back to updatedAt when no refund date exists', () => {
    const order = { _id: 'o', updatedAt: '2026-02-02T00:00:00.000Z' };
    assert.match(defaultIdempotencyKey(order, 50), /2026-02-02T00:00:00.000Z/);
});

test('settlement claim window is ten minutes', () => {
    assert.equal(SETTLEMENT_CLAIM_MS, 10 * 60 * 1000);
});
