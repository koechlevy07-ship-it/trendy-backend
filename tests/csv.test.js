const test = require('node:test');
const assert = require('node:assert/strict');
const { csvCell, toCsv, ORDER_HEADERS, orderRows, PRODUCT_HEADERS, productRows } = require('../utils/csv');

test('csvCell quotes and escapes embedded quotes', () => {
    assert.equal(csvCell('a"b'), '"a""b"');
    assert.equal(csvCell('a,b'), '"a,b"');
});

test('csvCell prefixes formula injection payloads', () => {
    assert.equal(csvCell('=SUM(A1:A2)'), '"\'=SUM(A1:A2)"');
    assert.equal(csvCell('+1234'), '"\'+1234"');
    assert.equal(csvCell('-1234'), '"\'-1234"');
    assert.equal(csvCell('@cmd'), '"\'@cmd"');
});

test('csvCell renders null/undefined as empty string', () => {
    assert.equal(csvCell(null), '""');
    assert.equal(csvCell(undefined), '""');
});

test('toCsv emits a header row and one row per item', () => {
    const csv = toCsv(['A', 'B'], [[1, 2], [3, 4]]);
    assert.equal(csv, '"A","B"\n"1","2"\n"3","4"');
});

test('orderRows produces one row per line with size/color/sku', () => {
    const orders = [{
        orderNumber: 'TW-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        shippingAddress: { fullName: 'Jane', phone: '0700' },
        email: 'jane@example.com',
        status: 'delivered',
        refundStatus: 'completed',
        refundAmount: 100,
        subtotal: 200,
        total: 200,
        paymentDetails: { paymentStatus: 'refunded' },
        items: [
            { name: 'Shirt', productId: 'p1', sku: 'S-BLK', size: 'M', color: 'Black', quantity: 2, price: 100, lineTotal: 200 }
        ]
    }];
    const rows = orderRows(orders);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.length, ORDER_HEADERS.length);
    assert.equal(row[0], 'TW-1');
    assert.equal(row[9], 'Shirt');
    assert.equal(row[12], 'M');
    assert.equal(row[13], 'Black');
    assert.equal(row[14], 2);
    assert.equal(row[16], 200);
});

test('orderRows emits a fallback row for an order with no items', () => {
    const rows = orderRows([{ orderNumber: 'TW-2', items: [] }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0][0], 'TW-2');
    assert.equal(rows[0][9], '');
});

test('productRows emits one row per variant and keeps variant price', () => {
    const products = [{
        _id: 'p1',
        name: 'Shirt',
        sku: 'SKU',
        price: 1000,
        category: 'Tops',
        brand: 'Trendy',
        status: 'published',
        stock: 8,
        variants: [
            { sku: 'SKU-M', size: 'M', color: 'Black', stock: 3, priceOverride: null },
            { sku: 'SKU-L', size: 'L', color: 'Red', stock: 5, priceOverride: 1200 }
        ]
    }];
    const rows = productRows(products);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].length, PRODUCT_HEADERS.length);
    assert.equal(rows[0][3], 'SKU-M');
    assert.equal(rows[0][7], 1000);
    assert.equal(rows[1][3], 'SKU-L');
    assert.equal(rows[1][7], 1200);
});

test('productRows emits one row for a product without variants', () => {
    const rows = productRows([{ _id: 'p2', name: 'Hat', price: 500, stock: 4, variants: [] }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0][1], 'Hat');
    assert.equal(rows[0][12], 4);
});
