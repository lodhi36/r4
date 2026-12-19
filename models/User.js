const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const UserSchema = new mongoose.Schema({
  firebaseUid: {
    type: String,
    index: true,
    default: null,
  },
  isCustomName: {
    type: Boolean,
    default: false,
  },
  isCustomPhoto: {
    type: Boolean,
    default: false,
  },
  email: {
    type: String,
    required: false,
    sparse: true,
    lowercase: true,
    trim: true,
  },
  username: {
    type: String,
    required: true,
    trim: true,
    index: true,
  },
  password: {
    type: String,
    required: false,
    default: '',
  },
  phoneNumber: {
    type: String,
    sparse: true,
    trim: true,
  },
  refreshToken: {
    type: String,
    default: null,
  },
  // Profile Setup fields
  name: {
    type: String,
    default: '',
  },
  age: {
    type: Number,
    default: null,
  },
  gender: {
    type: String,
    enum: ['Male', 'Female', ''],
    default: '',
  },
  lookingFor: {
    type: String,
    enum: ['Male', 'Female', ''],
    default: '',
  },
  bio: {
    type: String,
    default: '',
  },
  hobbies: {
    type: [String],
    default: [],
  },
  location: {
    type: mongoose.Schema.Types.Mixed,
    default: '',
  },
  currentLocation: {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
    address: { type: String, default: '' },
    timestamp: { type: Date, default: null },
  },
  storeLocation: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], default: [0, 0] }, // [longitude, latitude]
  },
  locationAccuracy: {
    type: Number,
    default: null,
  },
  locationSetAt: {
    type: Date,
    default: null,
  },
  locationLocked: {
    type: Boolean,
    default: false,
  },
  country: {
    type: String,
    default: '',
  },
  state: {
    type: String,
    default: '',
  },
  city: {
    type: String,
    default: '',
  },
  viewsCount: {
    type: Number,
    default: 0,
  },
  likesCount: {
    type: Number,
    default: 0,
  },
  profilePicture: {
    type: String,
    default: '',
  },
  photos: {
    type: [String],
    default: [], // Max 6 photos
  },
  isProfileComplete: {
    type: Boolean,
    default: false,
  },
  // Online Status & Push Notifications
  restaurant_status: {
    type: String,
    enum: ['online', 'offline'],
    default: 'offline',
  },
  pendingOffline: {
    type: Boolean,
    default: false,
    index: true,
  },
  rider_status: {
    type: String,
    enum: ['online', 'offline'],
    default: 'offline',
  },
  isOnline: {
    type: Boolean,
    default: false,
  },
  isAvailable: {
    type: Boolean,
    default: false,
  },
  lastSeen: {
    type: Date,
    default: Date.now,
  },
  pushToken: {
    type: String,
    default: '',
  },
  // Settings
  theme: {
    type: String,
    enum: ['light', 'dark'],
    default: 'light',
  },
  notificationsEnabled: {
    type: Boolean,
    default: true,
  },
  privacyProfileVisible: {
    type: Boolean,
    default: true,
  },
  // ── Face Verification & Biometric Multi-Role Auth ────────
  verificationStatus: {
    type: String,
    enum: ['pending', 'verified', 'rejected'],
    default: 'pending',
  },
  verificationDate: {
    type: Date,
    default: null,
  },
  verificationAttempts: {
    type: Number,
    default: 0,
  },
  verifiedFaceImage: {
    type: String,
    default: '',
    select: false,
  },
  faceSignature: {
    type: String,
    default: '',
    index: true,
  },
  biometricId: {
    type: String,
    default: '',
    index: true,
  },
  faceConsentGranted: {
    type: Boolean,
    default: true,
  },
  faceRegisteredAt: {
    type: Date,
    default: null,
  },
  // ── Wallet, Live Streaming & Gifts ─────────────────────────
  coins: {
    type: Number,
    default: 0,
  },
  totalEarnedCoins: {
    type: Number,
    default: 0,
  },
  walletBalance: {
    type: Number,
    default: 0,
  },
  totalEarnings: {
    type: Number,
    default: 0,
  },
  availableBalance: {
    type: Number,
    default: 0,
  },
  pocketBalance: {
    type: Number,
    default: 0,
  },
  cashInHand: {
    type: Number,
    default: 0,
  },
  cashLimit: {
    type: Number,
    default: 1500,
  },
  totalWithdrawn: {
    type: Number,
    default: 0,
  },
  totalGiftsReceived: {
    type: Number,
    default: 0,
  },
  earningsBreakdown: {
    voiceCalls: { type: Number, default: 0 },
    videoCalls: { type: Number, default: 0 },
    liveTokens: { type: Number, default: 0 },
    lockedMedia: { type: Number, default: 0 },
  },
  // ── Account Deletion ───────────────────────────────────────
  deletionScheduledAt: {
    type: Date,
    default: null,
  },
  // ── Blocked Users ──────────────────────────────────────────
  blockedUsers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  // ── Saved & Hidden Restaurants ────────────────────────────
  savedRestaurants: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  hiddenRestaurants: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  // ── Admin Flag ─────────────────────────────────────────────
  isAdmin: {
    type: Boolean,
    default: false,
  },
  role: {
    type: String,
    enum: ['user', 'admin', 'customer', 'supplier', 'seller_partner', 'delivery_partner', 'rider', 'provider'],
    default: 'user',
  },
  isSuspended: {
    type: Boolean,
    default: false,
  },
  businessCategoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Category',
    default: null,
    index: true,
  },
  businessCategoryName: {
    type: String,
    default: '',
  },
  businessType: {
    type: String,
    default: '',
  },
  business_type: {
    type: String,
    default: '',
  },
  categoryName: {
    type: String,
    default: '',
  },
  partnerType: {
    type: String,
    default: 'RESTAURANT',
  },
  // Canonical Supplier Identifier (Requirement 1)
  supplierId: {
    type: String,
    sparse: true,
    index: true,
    trim: true,
  },
  ownerUserId: {
    type: String,
    sparse: true,
    index: true,
    trim: true,
  },
  // Restaurant Partner Production Fields
  partnerId: {
    type: String,
    sparse: true,
    unique: true,
    trim: true,
  },
  ownerName: {
    type: String,
    default: '',
  },
  restaurantName: {
    type: String,
    default: '',
  },
  fullAddress: {
    type: String,
    default: '',
  },
  address: {
    type: String,
    default: '',
  },
  pincode: {
    type: String,
    default: '',
  },
  gstNumber: {
    type: String,
    default: '',
  },
  gstDocument: {
    type: String,
    default: '',
  },
  fssaiNumber: {
    type: String,
    default: '',
  },
  fssaiDocument: {
    type: String,
    default: '',
  },
  panNumber: {
    type: String,
    default: '',
  },
  panDocument: {
    type: String,
    default: '',
  },
  aadhaarDocument: {
    type: String,
    default: '',
  },
  documentsVerified: {
    type: Boolean,
    default: false,
  },
  deletionOtpHash: {
    type: String,
    default: null,
  },
  deletionOtpExpire: {
    type: Date,
    default: null,
  },
  isDeleted: {
    type: Boolean,
    default: false,
  },
  deletedAt: {
    type: Date,
    default: null,
  },
  documentVerification: {
    selfie: {
      status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
      rejectionReason: { type: String, default: '' },
      reviewedBy: { type: String, default: '' },
      reviewedAt: { type: Date, default: null },
    },
    aadhaar: {
      status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
      rejectionReason: { type: String, default: '' },
      reviewedBy: { type: String, default: '' },
      reviewedAt: { type: Date, default: null },
    },
    pan: {
      status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
      rejectionReason: { type: String, default: '' },
      reviewedBy: { type: String, default: '' },
      reviewedAt: { type: Date, default: null },
    },
    drivingLicense: {
      status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
      rejectionReason: { type: String, default: '' },
      reviewedBy: { type: String, default: '' },
      reviewedAt: { type: Date, default: null },
    },
  },
  coverImage: {
    type: String,
    default: '',
  },
  image: {
    type: String,
    default: '',
  },
  // ── Supplier Store Photos & YouTube Video (Customer-Facing Media) ──
  supplierPhotos: {
    type: [String],
    default: [],
  },
  // SPEC PART 8: Supplier Store Showcase - Exactly Three Photos
  storePhotos: {
    type: [String],
    default: [],
  },
  // SPEC PART 9: Supplier Video Animation (Lottie JSON)
  supplierLottieAnimation: {
    url: { type: String, default: '' },
    rawJson: { type: Object, default: null },
    title: { type: String, default: 'Store Video Animation' },
    isActive: { type: Boolean, default: true },
    fileSize: { type: Number, default: 0 },
    updatedAt: { type: Date, default: null },
  },
  youtubeVideoUrl: {
    type: String,
    default: '',
    trim: true,
  },
  openingTime: {
    type: String,
    default: '10:00 AM',
  },
  closingTime: {
    type: String,
    default: '11:00 PM',
  },
  workingDays: {
    type: [String],
    default: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  },
  holidays: {
    type: [String],
    default: [],
  },
  latitude: {
    type: Number,
    default: null,
  },
  longitude: {
    type: Number,
    default: null,
  },
  businessLatitude: {
    type: Number,
    default: null,
  },
  businessLongitude: {
    type: Number,
    default: null,
  },
  businessAddress: {
    type: String,
    default: '',
  },
  // SPEC PART 2: Permanent Supplier Store Location (Immutable unless explicit confirmation)
  permanentStoreLocation: {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
    formattedAddress: { type: String, default: '' },
    accuracy: { type: Number, default: null },
    confirmedAt: { type: Date, default: null },
    isConfirmed: { type: Boolean, default: false },
  },
  pendingStoreLocationUpdate: {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
    formattedAddress: { type: String, default: '' },
    requestedAt: { type: Date, default: null },
  },
  // SPEC PART 4 & 6: Customer Locations
  currentDeviceLocation: {
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
    address: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now },
  },
  savedDeliveryAddresses: [{
    tag: { type: String, enum: ['Home', 'Office', 'Other'], default: 'Home' },
    label: { type: String, default: 'Home' },
    houseNumber: { type: String, default: '' },
    floor: { type: String, default: '' },
    landmark: { type: String, default: '' },
    address: { type: String, default: '' },
    formattedAddress: { type: String, default: '' },
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], default: [0, 0] }, // [longitude, latitude]
    },
    locationAccuracy: { type: Number, default: null },
    isDefault: { type: Boolean, default: false },
    confirmedAt: { type: Date, default: Date.now },
  }],
  // SPEC PART 5 & 6: Real Rider Live Tracking
  riderLiveTracking: {
    liveGpsLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      accuracy: { type: Number, default: null },
      heading: { type: Number, default: 0 },
      speed: { type: Number, default: 0 },
      timestamp: { type: Date, default: null },
    },
    lastKnownGpsLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      accuracy: { type: Number, default: null },
      timestamp: { type: Date, default: null },
    },
    lastLocationUpdatedAt: { type: Date, default: null },
    gpsAccuracy: { type: Number, default: null },
    isTrackingActive: { type: Boolean, default: false },
  },
  businessLocation: {
    type: String,
    default: '',
  },
  liveLocation: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], default: [0, 0] },
  },
  isMobileVerified: {
    type: Boolean,
    default: false,
  },
  // Delivery Partner / Rider Fields
  vehicleType: {
    type: String,
    default: 'Bike',
  },
  vehicleNumber: {
    type: String,
    default: '',
  },
  drivingLicense: {
    type: String,
    default: '',
  },
  drivingLicenseDocument: {
    type: String,
    default: '',
  },
  upiId: {
    type: String,
    default: '',
  },
  panCard: {
    type: String,
    default: '',
  },
  aadhaarNumber: {
    type: String,
    default: '',
  },
  referralCode: {
    type: String,
    default: '',
  },
  zoneId: {
    type: String,
    default: '',
  },
  zoneName: {
    type: String,
    default: '',
  },
  approvalStatus: {
    type: String,
    enum: [
      'PENDING_TERMS',
      'PENDING_DOCUMENTS',
      'PENDING_VERIFICATION',
      'IN_REVIEW',
      'in_review',
      'approved',
      'rejected',
      'APPROVED',
      'REJECTED',
      'ADDITIONAL_DOCS_REQUESTED',
      'PENDING',
    ],
    default: 'APPROVED',
  },
  rejectionReason: {
    type: String,
    default: '',
  },
  additionalDocsNote: {
    type: String,
    default: '',
  },
  termsConsent: {
    accepted: {
      type: Boolean,
      default: false,
    },
    version: {
      type: String,
      default: '1.0',
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    signedName: {
      type: String,
      default: '',
    },
    ipAddress: {
      type: String,
      default: '',
    },
    clausesAccepted: {
      type: [String],
      default: [],
    },
    role: {
      type: String,
      default: '',
    },
  },
  locationTracking: {
    isLive: {
      type: Boolean,
      default: false,
    },
    lastLocationUpdate: {
      type: Date,
      default: null,
    },
    coordinates: {
      type: [Number],
      default: [0, 0],
    },
    accuracy: {
      type: Number,
      default: 0,
    },
    address: {
      type: String,
      default: '',
    },
    heading: {
      type: Number,
      default: 0,
    },
    speed: {
      type: Number,
      default: 0,
    },
  },
  // Rider Service Zone Selection Fields
  zone: {
    type: String,
    default: '',
  },
  selectedZone: {
    type: String,
    default: '',
  },
  zoneId: {
    type: String,
    default: '',
  },
  zoneGroup: {
    type: String,
    default: '',
  },
  zoneLatitude: {
    type: Number,
    default: null,
  },
  zoneLongitude: {
    type: Number,
    default: null,
  },
  zoneDistanceKm: {
    type: Number,
    default: null,
  },
  selectedZonePolygon: {
    type: [[Number]],
    default: [],
  },
  zoneSelectedAt: {
    type: Date,
    default: null,
  },
  // ── Network & Device Security Audit Fields ──
  lastLoginIp: {
    type: String,
    default: '',
  },
  ipVersion: {
    type: String,
    default: '',
  },
  registrationIp: {
    type: String,
    default: '',
  },
  lastLoginAt: {
    type: Date,
    default: null,
  },
}, {
  timestamps: true
});

UserSchema.index({ firebaseUid: 1, role: 1 }, { sparse: true });
UserSchema.index({ username: 1, role: 1 }, { unique: true, sparse: true });
UserSchema.index({ role: 1, isOnline: 1 });
UserSchema.index({ liveLocation: '2dsphere' });
UserSchema.index({ 'storeLocation': '2dsphere' }, { sparse: true });
UserSchema.index({ 'savedDeliveryAddresses.location': '2dsphere' }, { sparse: true });
UserSchema.index({ role: 1, approvalStatus: 1, isOnline: 1 });
UserSchema.index({ role: 1, isOnline: 1, rider_status: 1 });

// Keep GeoJSON liveLocation synced with latitude/longitude when updated
UserSchema.pre('save', function(next) {
  const lat = Number(this.businessLatitude || this.latitude || (this.permanentStoreLocation && this.permanentStoreLocation.latitude));
  const lon = Number(this.businessLongitude || this.longitude || (this.permanentStoreLocation && this.permanentStoreLocation.longitude));
  if (lat && lon && !isNaN(lat) && !isNaN(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
    this.liveLocation = { type: 'Point', coordinates: [lon, lat] };
  }
  next();
});

// Sync role, isAdmin and partnerType before saving
UserSchema.pre('save', function(next) {
  if (this.isAdmin) {
    this.role = 'admin';
  } else if (this.role === 'admin') {
    this.isAdmin = true;
  } else if (['customer', 'supplier', 'seller_partner', 'delivery_partner', 'rider', 'provider'].includes(this.role)) {
    this.isAdmin = false;
  } else {
    this.role = 'user';
    this.isAdmin = false;
  }

  // Derive and persist partnerType for suppliers / seller partners
  if (['supplier', 'seller_partner'].includes(this.role)) {
    if (!this.businessType && this.business_type) this.businessType = this.business_type;
    if (!this.business_type && this.businessType) this.business_type = this.businessType;

    const bType = (this.business_type || this.businessType || '').toLowerCase().trim();
    const rawCat = (this.businessCategoryName || this.categoryName || bType || '').toLowerCase();

    if (bType === 'beauty' || rawCat.includes('beauty') || rawCat.includes('salon') || rawCat.includes('cosmetic') || rawCat.includes('spa') || rawCat.includes('makeup')) {
      this.partnerType = 'BEAUTY';
    } else if (bType === 'grocery' || rawCat.includes('grocery') || rawCat.includes('kirana') || rawCat.includes('mart') || rawCat.includes('supermarket') || rawCat.includes('daily')) {
      this.partnerType = 'GROCERY';
    } else if (bType === 'vegetables' || rawCat.includes('veg') || rawCat.includes('sabji')) {
      this.partnerType = 'VEGETABLES';
    } else if (bType === 'fruits' || rawCat.includes('fruit') || rawCat.includes('fal')) {
      this.partnerType = 'FRUITS';
    } else if (bType === 'namkeen' || rawCat.includes('namkeen') || rawCat.includes('snack')) {
      this.partnerType = 'NAMKEEN';
    } else if (bType === 'oil_food' || rawCat.includes('oil') || rawCat.includes('food product')) {
      this.partnerType = 'OIL_FOOD';
    } else if (bType === 'stationery' || rawCat.includes('stationery') || rawCat.includes('stationary') || rawCat.includes('book') || rawCat.includes('pen') || rawCat.includes('office')) {
      this.partnerType = 'STATIONERY';
    } else if (bType === 'fashion' || rawCat.includes('fashion') || rawCat.includes('cloth') || rawCat.includes('apparel') || rawCat.includes('wear') || rawCat.includes('garment')) {
      this.partnerType = 'FASHION';
    } else if (bType === 'toys' || rawCat.includes('toy') || rawCat.includes('game') || rawCat.includes('kids') || rawCat.includes('baby')) {
      this.partnerType = 'TOYS';
    } else if (bType === 'restaurant' || rawCat.includes('food') || rawCat.includes('restaurant') || rawCat.includes('cafe') || rawCat.includes('hotel') || rawCat.includes('dhaba') || rawCat.includes('kitchen') || rawCat.includes('dine')) {
      this.partnerType = 'RESTAURANT';
    } else if (!this.partnerType) {
      this.partnerType = 'RESTAURANT';
    }

    if (!this.supplierId && this._id) {
      this.supplierId = this._id.toString();
    }
    if (!this.ownerUserId && this._id) {
      this.ownerUserId = this._id.toString();
    }
  }

  next();
});

// Hash password before saving if present and modified
UserSchema.pre('save', async function(next) {
  if (!this.password || !this.isModified('password')) return next();
  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (err) {
    next(err);
  }
});

// Compare password method
UserSchema.methods.comparePassword = async function(candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

module.exports = mongoose.model('User', UserSchema);
