const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRestorationLines, isLegacyOrder, STALE_CLAIM_MS } = require('../services/stockRelease');

test('buildRestorationLines snapshots stable line identity and variant id', () => {
    const lines = buildRestorationLines({
        items: [
            { lineId: 'l1', productId: 'p1', variantId: 'v1', variantKey: 'm|black|sku', quantity: 2 },
            { lineId: 'l2', productId: 'p2', quantity: '3' }
        ]
    });
    assert.equal(lines.length, 2);
    assert.equal(lines[0].lineId, 'l1');
    assert.equal(lines[0].variantId, 'v1');
    assert.equal(lines[0].status, 'pending');
    assert.equal(lines[1].quantity, 3);
    // A missing variantKey is derived from size/color/sku, never left undefined.
    assert.equal(lines[1].variantKey, '||');
});

test('buildRestorationLines clamps bad quantities to zero', () => {
    const lines = buildRestorationLines({
        items: [{ lineId: 'l1', productId: 'p1', quantity: -5 }, { lineId: 'l2', productId: 'p2', quantity: 'abc' }]
    });
    assert.equal(lines[0].quantity, 0);
    assert.equal(lines[1].quantity, 0);
});

test('isLegacyOrder is true when any line has no lineId', () => {
    assert.equal(isLegacyOrder({ items: [{ lineId: 'l1' }, { lineId: '' }] }), true);
    assert.equal(isLegacyOrder({ items: [{ lineId: 'l1' }] }), false);
    assert.equal(isLegacyOrder({ items: [] }), false);
    assert.equal(isLegacyOrder({}), false);
});

test('stale claim window is ten minutes', () => {
    assert.equal(STALE_CLAIM_MS, 10 * 60 * 1000);
});
