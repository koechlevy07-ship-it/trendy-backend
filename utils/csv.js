// CSV helpers shared by the export routes.
// Pure (no database imports) so they can be unit-tested without dependencies.

function csvCell(value) {
    let text = value === null || value === undefined ? '' : String(value);
    // Neutralise spreadsheet formula injection (CSV injection).
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
}

function toCsv(headers, rows) {
    const lines = [headers.map(csvCell).join(',')];
    for (const row of rows) lines.push(row.map(csvCell).join(','));
    return lines.join('\n');
}

const ORDER_HEADERS = [
    'Order Number', 'Order Date', 'Customer', 'Email', 'Phone',
    'Order Status', 'Payment Status', 'Refund Status', 'Refund Amount',
    'Product Name', 'Product ID', 'SKU', 'Size', 'Color',
    'Quantity', 'Item Price', 'Line Total',
    'Subtotal', 'Delivery', 'Discount', 'Order Total', 'Courier', 'Tracking'
];

// One row per order line so multi-item and multi-variant orders stay analysable.
function orderRows(orders) {
    const rows = [];
    for (const order of orders || []) {
        const invoice = order.paymentDetails || {};
        const items = Array.isArray(order.items) && order.items.length
            ? order.items
            : [{ name: '', productId: '', sku: '', size: '', color: '', quantity: 0, price: 0 }];
        for (const item of items) {
            rows.push([
                order.orderNumber || '',
                order.createdAt ? new Date(order.createdAt).toISOString() : '',
                order.shippingAddress?.fullName || order.user?.name || '',
                order.email || order.user?.email || '',
                order.shippingAddress?.phone || '',
                order.status || '',
                invoice.paymentStatus || 'pending',
                order.refundStatus || 'none',
                order.refundAmount || 0,
                item.name || '',
                item.productId ? String(item.productId) : '',
                item.sku || item.variantSku || '',
                item.size || '',
                item.color || '',
                item.quantity || 0,
                item.price || 0,
                item.lineTotal || (item.price || 0) * (item.quantity || 0),
                order.subtotal || 0,
                order.deliveryFee || 0,
                order.discount || 0,
                order.total || 0,
                order.courier || '',
                order.trackingNumber || ''
            ]);
        }
    }
    return rows;
}

const PRODUCT_HEADERS = [
    'Product ID', 'Name', 'SKU', 'Variant SKU', 'Size', 'Color',
    'Variant Quantity', 'Price', 'Original Price', 'Category', 'Brand',
    'Status', 'Total Stock'
];

// One row per variant. Products without variants still produce one row.
function productRows(products) {
    const rows = [];
    for (const product of products || []) {
        const variants = Array.isArray(product.variants) ? product.variants : [];
        const common = [
            product._id ? String(product._id) : '',
            product.name || '',
            product.sku || '',
            '', '', '',
            '',
            product.price || 0,
            product.originalPrice || '',
            product.category || '',
            product.brand || '',
            product.status || '',
            product.stock || 0
        ];
        if (!variants.length) {
            rows.push(common);
            continue;
        }
        for (const variant of variants) {
            rows.push([
                product._id ? String(product._id) : '',
                product.name || '',
                product.sku || '',
                variant.sku || '',
                variant.size || '',
                variant.color || '',
                variant.stock || 0,
                variant.priceOverride === null || variant.priceOverride === undefined
                    ? (product.price || 0)
                    : variant.priceOverride,
                product.originalPrice || '',
                product.category || '',
                product.brand || '',
                product.status || '',
                product.stock || 0
            ]);
        }
    }
    return rows;
}

module.exports = {
    csvCell,
    toCsv,
    ORDER_HEADERS,
    orderRows,
    PRODUCT_HEADERS,
    productRows
};
