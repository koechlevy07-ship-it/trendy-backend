const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normalize,
    hasVariants,
    variantKeyOf,
    resolveVariant,
    findVariant,
    variantStock,
    variantsTotal,
    sanitizeVariants
} = require('../utils/variantStock');

const product = {
    variants: [
        { _id: 'v1', size: 'M', color: 'Black', stock: 3, sku: 'SKU-M-BLK', priceOverride: null },
        { _id: 'v2', size: 'L', color: 'Black', stock: 0, sku: 'SKU-L-BLK', priceOverride: 1200 },
        { _id: 'v3', size: 'M', color: 'Red', stock: 5, sku: 'SKU-M-RED', priceOverride: null }
    ]
};

test('normalize trims and lowercases, null-safe', () => {
    assert.equal(normalize('  Black '), 'black');
    assert.equal(normalize(null), '');
    assert.equal(normalize(undefined), '');
});

test('variantKeyOf is stable and case/space insensitive', () => {
    assert.equal(variantKeyOf(' M ', 'Black', 'SKU-M-BLK'), variantKeyOf('m', 'black', 'sku-m-blk'));
});

test('hasVariants is false for non-variant products', () => {
    assert.equal(hasVariants({}), false);
    assert.equal(hasVariants({ variants: [] }), false);
    assert.equal(hasVariants(product), true);
});

test('resolveVariant returns exact match only for size AND color', () => {
    const exact = resolveVariant(product, 'M', 'Black');
    assert.equal(exact.status, 'exact');
    assert.equal(exact.variant._id, 'v1');
});

test('resolveVariant does not wildcard a missing color', () => {
    const result = resolveVariant(product, 'M', '');
    assert.equal(result.status, 'missing');
    assert.equal(result.variant, null);
});

test('resolveVariant does not wildcard a missing size', () => {
    const result = resolveVariant(product, '', 'Black');
    assert.equal(result.status, 'missing');
});

test('resolveVariant reports ambiguous when duplicates match', () => {
    const dup = {
        variants: [
            { _id: 'a', size: 'M', color: 'Black', stock: 1 },
            { _id: 'b', size: 'm', color: 'black', stock: 2 }
        ]
    };
    const result = resolveVariant(dup, 'M', 'Black');
    assert.equal(result.status, 'ambiguous');
    assert.equal(result.variant, null);
    assert.equal(result.candidates.length, 2);
});

test('resolveVariant handles non-variant products', () => {
    assert.equal(resolveVariant({}, 'M', 'Black').status, 'not_variant_product');
});

test('findVariant and variantStock return null when not exact', () => {
    assert.equal(findVariant(product, 'M', ''), null);
    assert.equal(variantStock(product, 'M', ''), null);
    assert.equal(variantStock(product, 'L', 'Black'), 0);
    assert.equal(variantStock(product, 'M', 'Black'), 3);
});

test('variantsTotal sums non-negative stock', () => {
    assert.equal(variantsTotal(product), 8);
    assert.equal(variantsTotal({ variants: [{ stock: -5 }, { stock: 2 }] }), 2);
});

test('sanitizeVariants dedupes by size/color and last wins', () => {
    const cleaned = sanitizeVariants([
        { size: 'M', color: 'Black', stock: 1 },
        { size: 'm', color: 'black', stock: 9, priceOverride: '1500' },
        { size: '', color: '', stock: 0 },
        { size: 'L', color: 'Red', stock: -3 }
    ]);
    assert.equal(cleaned.length, 2);
    assert.deepEqual(
        cleaned.map(v => [v.size, v.color, v.stock, v.priceOverride]),
        [['m', 'black', 9, 1500], ['L', 'Red', 0, null]]
    );
});
