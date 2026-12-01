const Joi = require('joi');

const validate = (schema, property = 'body') => {
    return (req, res, next) => {
        const { error } = schema.validate(req[property], { abortEarly: false, stripUnknown: true });
        if (error) {
            const messages = error.details.map(d => d.message);
            return res.status(400).json({ success: false, message: 'Validation error', errors: messages });
        }
        next();
    };
};

// Auth schemas
const registerSchema = Joi.object({
    name: Joi.string().trim().min(2).max(50).required(),
    email: Joi.string().email().lowercase().required(),
    password: Joi.string().min(8).max(128).pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#^()_+\-=])[A-Za-z\d@$!%*?&#^()_+\-=]/).required()
        .messages({ 'string.pattern.base': 'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character' })
});

const loginSchema = Joi.object({
    email: Joi.string().email().lowercase().required(),
    password: Joi.string().required()
});

// Product schemas
const productSchema = Joi.object({
    name: Joi.string().trim().min(1).max(200).required(),
    slug: Joi.string().trim().min(1).max(200).optional().allow(''),
    description: Joi.string().trim().max(10000).allow('').optional(),
    shortDescription: Joi.string().trim().max(300).allow('').optional(),
    price: Joi.number().min(0).required(),
    originalPrice: Joi.number().min(0).optional().allow(null, ''),
    stock: Joi.number().min(0).integer().optional(),
    stockThreshold: Joi.number().min(0).integer().optional(),
    sku: Joi.string().trim().max(50).allow('').optional(),
    brand: Joi.string().trim().max(100).allow('').optional(),
    material: Joi.string().trim().allow('').optional(),
    category: Joi.string().trim().allow('').optional(),
    gender: Joi.string().valid('men', 'women', 'kids', 'unisex').optional(),
    thumbnail: Joi.string().trim().allow('').optional(),
    images: Joi.alternatives().try(Joi.array().items(Joi.string()).max(10), Joi.string()).optional(),
    gallery: Joi.alternatives().try(Joi.array().items(Joi.string()).max(10), Joi.string()).optional(),
    images360: Joi.alternatives().try(Joi.array().items(Joi.string()).max(20), Joi.string()).optional(),
    sizes: Joi.alternatives().try(Joi.array().items(Joi.string().trim()).max(20), Joi.string()).optional(),
    ukSize: Joi.string().trim().allow('').optional(),
    colors: Joi.alternatives().try(Joi.array().items(Joi.string().trim()).max(20), Joi.string()).optional(),
    colorSwatches: Joi.array().items(Joi.object({
        name: Joi.string().trim().allow(''),
        hex: Joi.string().trim().allow(''),
        image: Joi.string().trim().allow('')
    })).optional(),
    variants: Joi.array().items(Joi.object({
        size: Joi.string().trim().allow('').max(50).optional(),
        color: Joi.string().trim().allow('').max(50).optional(),
        sku: Joi.string().trim().allow('').max(80).optional(),
        stock: Joi.number().min(0).integer().optional(),
        priceOverride: Joi.number().min(0).optional().allow(null, '')
    })).max(200).optional(),
    specifications: Joi.array().items(Joi.object({
        key: Joi.string().trim().allow(''),
        value: Joi.string().trim().allow('')
    })).optional(),
    tags: Joi.alternatives().try(Joi.array().items(Joi.string().trim()).max(20), Joi.string()).optional(),
    relatedProducts: Joi.array().items(Joi.string()).optional(),
    limitedPieces: Joi.number().min(0).integer().optional(),
    limitedAvailable: Joi.boolean().optional(),
    preOrder: Joi.boolean().optional(),
    soldOut: Joi.boolean().optional(),
    deliveryEstimate: Joi.string().trim().max(100).allow('').optional(),
    featured: Joi.boolean().optional(),
    isNewArrival: Joi.boolean().optional(),
    isBestSeller: Joi.boolean().optional(),
    flashSale: Joi.boolean().optional(),
    flashSalePrice: Joi.number().min(0).optional().allow(null, ''),
    flashSaleEnd: Joi.date().optional().allow(null, ''),
    sponsored: Joi.boolean().optional(),
    installmentEligible: Joi.boolean().optional(),
    installmentPrice: Joi.number().min(0).optional().allow(null, ''),
    visibility: Joi.string().valid('visible', 'hidden', 'featured-only').optional(),
    status: Joi.string().valid('published', 'draft', 'archived').optional()
});

// Order schemas
const orderSchema = Joi.object({
    items: Joi.array().items(Joi.object({
        productId: Joi.string().required(),
        name: Joi.string().required(),
        price: Joi.number().min(0).required(),
        quantity: Joi.number().min(1).integer().required(),
        size: Joi.string().allow('').optional(),
        color: Joi.string().allow('').optional(),
        image: Joi.string().allow('').optional()
    })).min(1).required(),
    shippingAddress: Joi.object({
        fullName: Joi.string().trim().min(2).max(100).required(),
        phone: Joi.string().trim().min(5).max(20).required(),
        address: Joi.string().trim().min(5).max(300).required(),
        city: Joi.string().trim().min(2).max(100).required(),
        email: Joi.string().trim().allow('').optional(),
        county: Joi.string().trim().allow('').optional(),
        street: Joi.string().trim().allow('').optional(),
        apartment: Joi.string().trim().allow('').optional(),
        postalCode: Joi.string().trim().allow('').optional(),
        country: Joi.string().trim().min(2).max(100).optional().default('Kenya'),
        deliveryInstructions: Joi.string().trim().allow('').optional()
    }).required(),
    billingAddress: Joi.object({
        fullName: Joi.string().trim().allow('').optional(),
        phone: Joi.string().trim().allow('').optional(),
        email: Joi.string().trim().allow('').optional(),
        county: Joi.string().trim().allow('').optional(),
        city: Joi.string().trim().allow('').optional(),
        street: Joi.string().trim().allow('').optional(),
        apartment: Joi.string().trim().allow('').optional(),
        postalCode: Joi.string().trim().allow('').optional(),
        country: Joi.string().trim().allow('').optional()
    }).optional(),
    deliveryMethod: Joi.object({
        type: Joi.string().valid('standard', 'express', 'same-day', 'pickup').optional().default('standard'),
        label: Joi.string().trim().allow('').optional(),
        fee: Joi.number().min(0).optional(),
        estimatedDays: Joi.string().trim().allow('').optional(),
        provider: Joi.string().trim().allow('').optional()
    }).optional(),
    paymentMethod: Joi.string().valid('cash', 'mpesa', 'card', 'bank', 'whatsapp').optional().default('cash'),
    discount: Joi.number().min(0).optional().default(0),
    couponCode: Joi.string().trim().allow('').optional(),
    couponDiscount: Joi.number().min(0).optional().default(0),
    giftCardCode: Joi.string().trim().allow('').optional(),
    giftCardDiscount: Joi.number().min(0).optional().default(0),
    loyaltyPointsRedeemed: Joi.number().min(0).integer().optional().default(0),
    loyaltyDiscount: Joi.number().min(0).optional().default(0),
    notes: Joi.string().trim().max(500).allow('').optional()
});

// Contact schema
const contactSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).required(),
    email: Joi.string().email().lowercase().required(),
    phone: Joi.string().trim().max(20).allow('').optional(),
    subject: Joi.string().trim().max(200).allow('').optional(),
    message: Joi.string().trim().min(10).max(2000).required()
});

// Review schema
const reviewSchema = Joi.object({
    product: Joi.string().required(),
    rating: Joi.number().min(1).max(5).integer().required(),
    comment: Joi.string().trim().max(1000).allow('').optional(),
    title: Joi.string().trim().max(100).allow('').optional()
});

// Q&A schema
const qaSchema = Joi.object({
    productId: Joi.string().required(),
    text: Joi.string().trim().min(3).max(1000).required()
});

const answerSchema = Joi.object({
    text: Joi.string().trim().min(3).max(2000).required()
});

// Coupon schema
const couponSchema = Joi.object({
    code: Joi.string().trim().min(3).max(30).required(),
    discount: Joi.number().min(0).max(100).required(),
    discountType: Joi.string().valid('percentage', 'fixed').required(),
    minOrder: Joi.number().min(0).optional(),
    expiry: Joi.date().optional(),
    usageLimit: Joi.number().min(0).integer().optional(),
    active: Joi.boolean().optional()
});

// RBAC schemas
const adminUserCreateSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).required(),
    email: Joi.string().email().lowercase().required(),
    password: Joi.string().min(6).max(128).required(),
    username: Joi.string().trim().min(2).max(50).optional().allow(''),
    phone: Joi.string().trim().max(20).optional().allow(''),
    department: Joi.string().optional().allow('', null),
    roleId: Joi.string().optional().allow('', null),
    profilePhoto: Joi.string().optional().allow('', null),
    notes: Joi.string().optional().allow('', null)
});

const adminUserUpdateSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).optional(),
    email: Joi.string().email().lowercase().optional(),
    password: Joi.string().min(6).max(128).optional().allow(''),
    username: Joi.string().trim().min(2).max(50).optional().allow(''),
    phone: Joi.string().trim().max(20).optional().allow(''),
    department: Joi.string().optional().allow('', null),
    roleId: Joi.string().optional().allow('', null),
    status: Joi.string().valid('active', 'suspended', 'blocked', 'pending_verification').optional(),
    profilePhoto: Joi.string().optional().allow('', null),
    notes: Joi.string().optional().allow('', null)
}).min(1);

const roleSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).required(),
    slug: Joi.string().trim().min(2).max(100).optional(),
    description: Joi.string().trim().max(500).optional().allow(''),
    permissions: Joi.array().items(Joi.object({
        module: Joi.string().trim().required(),
        actions: Joi.array().items(Joi.string().trim()).default([])
    })).optional(),
    isDefault: Joi.boolean().optional(),
    isSystem: Joi.boolean().optional(),
    priority: Joi.number().integer().optional()
});

const departmentSchema = Joi.object({
    name: Joi.string().trim().min(2).max(100).required(),
    description: Joi.string().trim().max(500).optional().allow(''),
    managerId: Joi.string().optional().allow('', null),
    parentDepartment: Joi.string().optional().allow('', null),
    isActive: Joi.boolean().optional(),
    color: Joi.string().optional().allow(''),
    icon: Joi.string().optional().allow('')
});

const securityPolicySchema = Joi.object({
    passwordMinLength: Joi.number().integer().min(6).max(64).optional(),
    passwordRequireUppercase: Joi.boolean().optional(),
    passwordRequireLowercase: Joi.boolean().optional(),
    passwordRequireNumber: Joi.boolean().optional(),
    passwordRequireSpecial: Joi.boolean().optional(),
    sessionTimeoutMinutes: Joi.number().integer().min(1).optional(),
    maxLoginAttempts: Joi.number().integer().min(1).optional(),
    accountLockoutMinutes: Joi.number().integer().min(1).optional(),
    jwtExpiration: Joi.string().optional().allow(''),
    maxSessionsPerUser: Joi.number().integer().min(1).optional(),
    enforceTwoFactor: Joi.boolean().optional(),
    ipWhitelist: Joi.array().items(Joi.string()).optional(),
    maintenanceMode: Joi.boolean().optional(),
    maintenanceMessage: Joi.string().optional().allow(''),
    maintenanceAllowAdmin: Joi.boolean().optional()
});

module.exports = {
    validate,
    schemas: {
        register: registerSchema,
        login: loginSchema,
        product: productSchema,
        order: orderSchema,
        contact: contactSchema,
        review: reviewSchema,
        qa: qaSchema,
        answer: answerSchema,
        coupon: couponSchema,
        adminUser: adminUserCreateSchema,
        adminUserCreate: adminUserCreateSchema,
        adminUserUpdate: adminUserUpdateSchema,
        role: roleSchema,
        department: departmentSchema,
        securityPolicy: securityPolicySchema
    }
};
