const mongoose = require('mongoose');

const MenuItemSchema = new mongoose.Schema({
  restaurantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  },
  name: {
    type: String,
    required: true,
    trim: true,
  },
  price: {
    type: Number,
    required: true,
    min: 0,
  },
  discountPrice: {
    type: Number,
    min: 0,
    default: null,
  },
  mrp: {
    type: Number,
    min: 0,
  },
  category: {
    type: String,
    default: 'Main Course',
    trim: true,
  },
  subCategory: {
    type: String,
    default: '',
    trim: true,
  },
  description: {
    type: String,
    default: '',
    trim: true,
  },
  image: {
    type: String,
    default: '',
  },
  images: [{
    type: String,
  }],
  // ── SPEC REQ 3: PRODUCT JSON / LOTTIE LINKED SPECIFICALLY TO THIS PRODUCT ──
  productJson: {
    url: { type: String, default: '' },
    filename: { type: String, default: '' },
    fileSize: { type: Number, default: 0 },
    uploadedAt: { type: Date, default: null },
  },
  productJsonUrl: {
    type: String,
    default: '',
  },
  // ── SPEC REQ 3: SIZES & STOCK ──
  size: {
    type: String,
    default: '',
    trim: true,
  },
  sizes: [{
    type: String,
    trim: true,
  }],
  colors: [{
    type: String,
    trim: true,
  }],
  variants: [
    {
      name: { type: String, trim: true },
      options: [{ type: String, trim: true }],
    },
  ],
  stockQuantity: {
    type: Number,
    default: 50,
    min: 0,
  },
  status: {
    type: String,
    enum: ['Active', 'Inactive', 'Out of Stock'],
    default: 'Active',
  },
  isVeg: {
    type: Boolean,
    default: true,
  },
  isAvailable: {
    type: Boolean,
    default: true,
  },
  // ── Refundable / Non-Refundable Policy (Set by Supplier) ───
  isRefundable: {
    type: Boolean,
    default: false,
  },
  refundPolicy: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Demographic / Audience (Strict Fashion only; empty for Vegetables/Fruits/Food/etc.) ───
  demographic: {
    type: String,
    enum: ['Men', 'Women', 'Boys', 'Girls', 'Kids', 'Unisex', 'All', ''],
    default: '',
  },
  categorySchemaType: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Vegetables & Fruits Attributes ──
  unitWeight: {
    type: String,
    default: '',
    trim: true,
  },
  unitPriceLabel: {
    type: String,
    default: '',
    trim: true,
  },
  freshnessType: {
    type: String,
    default: '',
    trim: true,
  },
  storageTip: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Fashion Attributes ──
  color: {
    type: String,
    default: '',
    trim: true,
  },
  fabricMaterial: {
    type: String,
    default: '',
    trim: true,
  },
  fitPattern: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Toys Attributes ──
  ageGroup: {
    type: String,
    default: '',
    trim: true,
  },
  material: {
    type: String,
    default: '',
    trim: true,
  },
  batteryRequired: {
    type: Boolean,
    default: false,
  },
  safetyNote: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Food / Restaurant Attributes ──
  dietaryType: {
    type: String,
    enum: ['Pure Veg', 'Non-Veg', 'Egg', ''],
    default: '',
  },
  servingSize: {
    type: String,
    default: '',
    trim: true,
  },
  prepTimeMinutes: {
    type: Number,
    default: null,
  },
  spiceLevel: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Kirana / Grocery Attributes ──
  packSize: {
    type: String,
    default: '',
    trim: true,
  },
  packType: {
    type: String,
    default: '',
    trim: true,
  },
  expiryDate: {
    type: String,
    default: '',
    trim: true,
  },
  // ── Beauty & Personal Care Attributes ──
  skinHairType: {
    type: String,
    default: '',
    trim: true,
  },
  netVolume: {
    type: String,
    default: '',
    trim: true,
  },
  variantShade: {
    type: String,
    default: '',
    trim: true,
  },
  keyIngredients: {
    type: String,
    default: '',
    trim: true,
  },
  videoUrl: {
    type: String,
    default: '',
    trim: true,
  },
  brand: {
    type: String,
    default: '',
    trim: true,
  },
  rating: {
    type: Number,
    default: 4.3,
  },
  reviewsCount: {
    type: Number,
    default: 24,
  },
}, {
  timestamps: true,
});

MenuItemSchema.index({ restaurantId: 1, category: 1 });
MenuItemSchema.index({ restaurantId: 1, subCategory: 1 });

module.exports = mongoose.model('MenuItem', MenuItemSchema);
