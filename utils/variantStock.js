// Shared helpers for per size/color stock.
// Products without variants keep working exactly as before.

function normalize(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

function getVariants(product) {
    return product && Array.isArray(product.variants) ? product.variants : [];
}

function hasVariants(product) {
    return getVariants(product).length > 0;
}

// Stable key for a size/color combination. Stored on order lines so later
// product edits cannot silently change which variant a line refers to.
function variantKeyOf(size, color, sku) {
    return [normalize(size), normalize(color), normalize(sku)].join('|');
}

function resolveVariant(product, size, color) {
    const list = getVariants(product);
    if (!list.length) return { status: 'not_variant_product', variant: null, candidates: [] };

    const wantSize = normalize(size);
    const wantColor = normalize(color);
    // Without any selected option we cannot safely pick a variant.
    if (!wantSize && !wantColor) return { status: 'missing', variant: null, candidates: [] };

    // Exact size+color only. Wildcard/"any" fallbacks are intentionally not
    // allowed: they can silently reserve stock from the wrong variant.
    const candidates = list.filter(v =>
        normalize(v.size) === wantSize && normalize(v.color) === wantColor
    );

    if (candidates.length === 1) return { status: 'exact', variant: candidates[0], candidates };
    if (candidates.length > 1) return { status: 'ambiguous', variant: null, candidates };
    return { status: 'missing', variant: null, candidates: [] };
}

function findVariant(product, size, color) {
    const resolved = resolveVariant(product, size, color);
    return resolved.status === 'exact' ? resolved.variant : null;
}

function variantStock(product, size, color) {
    const variant = findVariant(product, size, color);
    if (!variant) return null;
    const value = Number(variant.stock);
    return Number.isFinite(value) ? Math.max(0, value) : null;
}

function variantsTotal(product) {
    return getVariants(product).reduce((sum, v) => {
        const n = Number(v.stock);
        return sum + (Number.isFinite(n) ? Math.max(0, n) : 0);
    }, 0);
}

function sanitizeVariants(value) {
    if (!Array.isArray(value)) return [];

    const byKey = new Map();
    for (const item of value) {
        if (!item || typeof item !== 'object') continue;

        const size = String(item.size == null ? '' : item.size).trim().slice(0, 50);
        const color = String(item.color == null ? '' : item.color).trim().slice(0, 50);
        const rawStock = Number(item.stock !== undefined ? item.stock : item.stockQuantity);
        const stock = Number.isFinite(rawStock) ? Math.max(0, Math.floor(rawStock)) : 0;
        if (!size && !color && stock === 0) continue;

        let priceOverride = null;
        if (item.priceOverride !== undefined && item.priceOverride !== null && item.priceOverride !== '') {
            const price = Number(item.priceOverride);
            if (Number.isFinite(price) && price >= 0) priceOverride = price;
        }

        const variant = {
            size,
            color,
            stock,
            sku: String(item.sku == null ? '' : item.sku).trim().slice(0, 80),
            priceOverride
        };
        // Last entry wins for a duplicate size/color combination.
        byKey.set(`${normalize(size)}|${normalize(color)}`, variant);
    }

    return Array.from(byKey.values()).slice(0, 200);
}

module.exports = {
    normalize,
    getVariants,
    hasVariants,
    variantKeyOf,
    resolveVariant,
    findVariant,
    variantStock,
    variantsTotal,
    sanitizeVariants
};
