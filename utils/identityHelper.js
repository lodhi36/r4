const jwt = require('jsonwebtoken');

const getJwtSecrets = () => [
  process.env.JWT_SECRET,
  'jwt_secret_dating_app_key',
  'supersecretjwtkey12345',
  'fallback_secret',
].filter(Boolean);

const getRefreshSecrets = () => [
  process.env.JWT_REFRESH_SECRET,
  process.env.JWT_SECRET,
  'jwt_refresh_secret_dating_app_key',
  'jwt_secret_dating_app_key',
  'supersecretjwtkey12345',
].filter(Boolean);

/**
 * Normalize any legacy or frontend role string into canonical DB role:
 * 'customer' | 'supplier' | 'rider' | 'admin'
 */
const normalizeRole = (rawRole) => {
  const r = String(rawRole || '').toLowerCase().trim();
  if (!r || r === 'customer' || r === 'user') return 'customer';
  if (r === 'supplier' || r === 'seller_partner' || r === 'restaurant') return 'supplier';
  if (r === 'rider' || r === 'delivery' || r === 'delivery_partner' || r === 'provider') return 'rider';
  if (r === 'admin') return 'admin';
  return r;
};

/**
 * Uppercase identity role enum per security specification.
 */
const toCanonicalRoleEnum = (rawRole) => {
  const norm = normalizeRole(rawRole);
  if (norm === 'supplier') return 'SUPPLIER';
  if (norm === 'rider') return 'DELIVERY_PARTNER';
  if (norm === 'admin') return 'ADMIN';
  return 'CUSTOMER';
};

/**
 * Verify JWT signature strictly against known server secrets.
 * NEVER uses unverified jwt.decode fallback.
 */
const verifyJwtToken = (token) => {
  if (!token || typeof token !== 'string') return null;
  const secrets = getJwtSecrets();
  for (const secret of secrets) {
    try {
      const decoded = jwt.verify(token, secret);
      if (decoded && decoded.id) {
        return decoded;
      }
    } catch (_) {}
  }
  return null;
};

const signAccessToken = (id, role) => {
  const normRole = normalizeRole(role || 'customer');
  return jwt.sign(
    { id: String(id), role: normRole },
    process.env.JWT_SECRET || 'jwt_secret_dating_app_key',
    { expiresIn: '3650d' }
  );
};

const signRefreshToken = (id, role) => {
  const normRole = normalizeRole(role || 'customer');
  return jwt.sign(
    { id: String(id), role: normRole },
    process.env.JWT_REFRESH_SECRET || 'jwt_refresh_secret_dating_app_key',
    { expiresIn: '3650d' }
  );
};

/**
 * Resolve clean 10-digit mobile number if possible.
 */
const cleanPhone10 = (raw) => {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

/**
 * Build a strictly role-isolated user identity payload for frontend consumption.
 * Prevents Customer objects from carrying Supplier fields (or vice-versa).
 */
const sanitizeUserForRole = (userDoc) => {
  if (!userDoc) return null;
  const u = typeof userDoc.toObject === 'function' ? userDoc.toObject() : { ...userDoc };
  const normRole = normalizeRole(u.role);
  const idStr = String(u._id || u.id || '');
  const phone = u.phoneNumber || u.phone || '';

  const accountStatus = u.isSuspended
    ? 'SUSPENDED'
    : (u.approvalStatus ? String(u.approvalStatus).toUpperCase() : 'ACTIVE');

  const common = {
    _id: u._id || idStr,
    id: u._id || idStr,
    userId: idStr,
    username: u.username,
    email: u.email,
    phoneNumber: phone,
    phone,
    role: normRole,
    canonicalRole: toCanonicalRoleEnum(normRole),
    accountStatus,
    isSuspended: Boolean(u.isSuspended),
    isMobileVerified: Boolean(u.isMobileVerified),
    isProfileComplete: Boolean(u.isProfileComplete),
    profilePicture: u.profilePicture || '',
    theme: u.theme,
    createdAt: u.createdAt,
  };

  if (normRole === 'supplier') {
    const storeName = (u.restaurantName || u.name || 'Restaurant Partner').trim();
    return {
      ...common,
      name: storeName,
      restaurantName: storeName,
      ownerName: u.ownerName || '',
      roleType: 'PARTNER',
      partnerId: u.partnerId,
      partnerType: u.partnerType,
      businessType: u.businessType,
      business_type: u.business_type || u.businessType,
      supplierId: idStr,
      ownerUserId: idStr,
      restaurantId: idStr,
      businessId: idStr,
      categoryName: u.categoryName || u.businessCategoryName || '',
      businessCategoryName: u.businessCategoryName || u.categoryName || '',
      businessCategoryId: u.businessCategoryId,
      category: u.category,
      fullAddress: u.fullAddress || u.businessAddress || u.address || u.location || '',
      address: u.address || u.fullAddress || u.businessAddress || u.location || '',
      location: u.location || u.fullAddress || u.businessAddress || u.address || '',
      businessAddress: u.businessAddress || u.fullAddress || u.address || u.location || '',
      businessLocation: u.businessLocation || u.location || u.fullAddress || u.address || '',
      city: u.city || '',
      state: u.state || '',
      pincode: u.pincode || '',
      latitude: u.businessLatitude || u.latitude || null,
      longitude: u.businessLongitude || u.longitude || null,
      businessLatitude: u.businessLatitude || u.latitude || null,
      businessLongitude: u.businessLongitude || u.longitude || null,
      locationCoords: u.locationCoords,
      permanentStoreLocation: u.permanentStoreLocation || null,
      coverImage: u.coverImage || u.profilePicture || '',
      image: u.image || u.profilePicture || '',
      photos: Array.isArray(u.photos) ? u.photos.filter((p) => typeof p === 'string' && !p.startsWith('data:image')) : [],
      supplierPhotos: Array.isArray(u.supplierPhotos) ? u.supplierPhotos.filter((p) => typeof p === 'string' && !p.startsWith('data:image')) : [],
      storePhotos: Array.isArray(u.storePhotos) ? u.storePhotos : [],
      supplierLottieAnimation: u.supplierLottieAnimation || null,
      approvalStatus: u.approvalStatus || 'PENDING',
      isOnline: Boolean(u.isOnline || u.restaurant_status === 'online'),
      isAvailable: Boolean(u.isAvailable),
      isActive: u.isActive !== false,
      restaurant_status: u.restaurant_status || (u.isOnline ? 'online' : 'offline'),
      openingTime: u.openingTime,
      closingTime: u.closingTime,
      upiId: u.upiId || '',
      bio: u.bio || '',
      profile: {
        name: storeName,
        restaurantName: storeName,
        ownerName: u.ownerName || '',
        categoryName: u.categoryName || u.businessCategoryName || '',
        address: u.fullAddress || u.businessAddress || u.address || u.location || '',
        profilePicture: u.profilePicture || '',
      },
    };
  }

  if (normRole === 'rider') {
    const riderName = (u.name || u.ownerName || 'Delivery Partner').trim();
    return {
      ...common,
      name: riderName,
      riderId: idStr,
      roleType: 'DELIVERY',
      approvalStatus: u.approvalStatus || 'APPROVED',
      verificationStatus: u.verificationStatus,
      verifiedFaceImage: u.verifiedFaceImage || u.profilePicture || '',
      vehicleType: u.vehicleType || 'Bike',
      vehicleNumber: u.vehicleNumber || '',
      drivingLicense: u.drivingLicense || '',
      isOnline: Boolean(u.isOnline || u.rider_status === 'online'),
      isAvailable: Boolean(u.isAvailable),
      rider_status: u.rider_status || (u.isOnline ? 'online' : 'offline'),
      pendingOffline: Boolean(u.pendingOffline),
      location: u.location || u.fullAddress || u.address || '',
      address: u.address || u.fullAddress || u.location || '',
      fullAddress: u.fullAddress || u.address || u.location || '',
      latitude: u.latitude || null,
      longitude: u.longitude || null,
      locationCoords: u.locationCoords,
      currentLocation: u.currentLocation || null,
      upiId: u.upiId || '',
      profile: {
        name: riderName,
        vehicleType: u.vehicleType || 'Bike',
        vehicleNumber: u.vehicleNumber || '',
        profilePicture: u.profilePicture || '',
      },
    };
  }

  if (normRole === 'admin') {
    return {
      ...common,
      name: u.name || 'Admin',
      roleType: 'ADMIN',
      isAdmin: true,
      profile: {
        name: u.name || 'Admin',
        profilePicture: u.profilePicture || '',
      },
    };
  }

  // Strictly Customer: NEVER expose restaurantName, supplierId, partnerId, restaurant_status!
  const custName = (u.name || u.username || 'Customer').trim();
  return {
    ...common,
    name: custName,
    roleType: 'CUSTOMER',
    location: u.location || u.fullAddress || u.address || '',
    address: u.address || u.fullAddress || u.location || '',
    fullAddress: u.fullAddress || u.address || u.location || '',
    city: u.city || '',
    area: u.area || '',
    latitude: u.latitude || null,
    longitude: u.longitude || null,
    locationCoords: u.locationCoords,
    bio: u.bio || '',
    hobbies: u.hobbies,
    upiId: u.upiId || '',
    verificationStatus: u.verificationStatus,
    savedRestaurants: u.savedRestaurants || [],
    hiddenRestaurants: u.hiddenRestaurants || [],
    profile: {
      name: custName,
      address: u.fullAddress || u.address || u.location || '',
      profilePicture: u.profilePicture || '',
    },
  };
};

module.exports = {
  getJwtSecrets,
  getRefreshSecrets,
  normalizeRole,
  toCanonicalRoleEnum,
  verifyJwtToken,
  signAccessToken,
  signRefreshToken,
  cleanPhone10,
  sanitizeUserForRole,
};

