/**
 * Canonical Store Eligibility, Coordinate Extraction & Real-Time Visibility Event Helper
 * Keeps Customer Home & Delivery Partner Home store lists 100% consistent.
 */

const SUPPLIER_ROLES = new Set([
  'supplier',
  'seller_partner',
  'seller',
  'restaurant',
  'merchant',
  'store',
  'business',
]);

const EXCLUDED_ROLES = new Set([
  'customer',
  'user',
  'client',
  'rider',
  'delivery',
  'delivery_partner',
  'provider',
  'driver',
  'admin',
  'superadmin',
]);

// Known dummy coordinates that must never be treated as real GPS locations
const KNOWN_DUMMY_COORDS = [
  [23.2599, 77.4126], // Bhopal static dummy
  [23.2330, 77.4350], // Booking test dummy
  [23.2505, 77.4065], // Old Bhopal polygon center dummy
  [23.3050, 77.4200], // Islamnagar map default dummy
  [28.6139, 77.2090], // New Delhi dummy
  [28.6129, 77.2295], // Kartavya Path dummy
];

function isDummyCoordinates(lat, lon) {
  const nLat = Number(lat);
  const nLon = Number(lon);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLon)) return true;
  if (nLat === 0 || nLon === 0) return true;
  if (nLat < -90 || nLat > 90 || nLon < -180 || nLon > 180) return true;

  for (const [dLat, dLon] of KNOWN_DUMMY_COORDS) {
    if (Math.abs(nLat - dLat) < 0.0005 && Math.abs(nLon - dLon) < 0.0005) {
      return true;
    }
  }
  return false;
}

function isValidCoordinates(lat, lon) {
  return !isDummyCoordinates(lat, lon);
}

function calculateHaversineDistanceKm(lat1, lon1, lat2, lon2) {
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);
  if (
    !Number.isFinite(nLat1) ||
    !Number.isFinite(nLon1) ||
    !Number.isFinite(nLat2) ||
    !Number.isFinite(nLon2) ||
    nLat1 === 0 ||
    nLon1 === 0 ||
    nLat2 === 0 ||
    nLon2 === 0
  ) {
    return null;
  }
  const R = 6371;
  const dLat = (nLat2 - nLat1) * (Math.PI / 180);
  const dLon = (nLon2 - nLon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(nLat1 * (Math.PI / 180)) *
      Math.cos(nLat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((R * c).toFixed(2));
}

/**
 * Extract canonical real GPS coordinates from a Supplier/Store document.
 */
function extractStoreCoordinates(store) {
  if (!store) return null;
  const candidates = [
    [store.businessLatitude, store.businessLongitude],
    [store.permanentStoreLocation?.latitude, store.permanentStoreLocation?.longitude],
    [store.latitude, store.longitude],
    [store.locationCoords?.latitude, store.locationCoords?.longitude],
    [store.locationCoords?.lat, store.locationCoords?.lon],
    [store.currentDeviceLocation?.latitude, store.currentDeviceLocation?.longitude],
    Array.isArray(store.liveLocation?.coordinates) && store.liveLocation.coordinates.length >= 2
      ? [store.liveLocation.coordinates[1], store.liveLocation.coordinates[0]]
      : [0, 0],
  ];

  for (const [rawLat, rawLon] of candidates) {
    const lat = Number(rawLat || 0);
    const lon = Number(rawLon || 0);
    if (isValidCoordinates(lat, lon)) {
      return { latitude: lat, longitude: lon };
    }
  }
  return null;
}

function resolveStoreCategory(store) {
  if (!store) return 'General';
  return (
    String(
      store.businessCategoryName ||
        store.categoryName ||
        store.businessType ||
        store.business_type ||
        store.partnerType ||
        'General'
    ).trim() || 'General'
  );
}

function resolveStoreAddress(store) {
  if (!store) return 'Verified Store Location';
  const raw =
    store.businessAddress ||
    store.permanentStoreLocation?.address ||
    store.fullAddress ||
    store.address ||
    store.businessLocation ||
    store.location ||
    store.currentDeviceLocation?.address ||
    '';
  if (typeof raw === 'object' && raw !== null) {
    return String(raw.fullAddress || raw.address || raw.location || 'Verified Store Location').trim();
  }
  const clean = String(raw || '').trim();
  return clean && clean !== '[object Object]' ? clean : 'Verified Store Location';
}

/**
 * Canonical Store Eligibility Check:
 * Matches Customer Home eligibility rules + requires real non-dummy GPS coordinates.
 */
function isStoreEligibleForDiscovery(store) {
  if (!store) return false;
  const roleStr = String(store.role || '').trim().toLowerCase();
  if (EXCLUDED_ROLES.has(roleStr)) return false;

  const isSupplierLike =
    SUPPLIER_ROLES.has(roleStr) ||
    Boolean(store.restaurantName || store.businessName || store.categoryName || store.businessCategoryName);
  if (!isSupplierLike) return false;

  if (store.isActive === false || store.isSuspended === true) return false;

  const approvalStatus = String(store.approvalStatus || '').trim().toUpperCase();
  if (approvalStatus !== 'APPROVED') return false;

  // Must be explicitly ONLINE (not offline)
  const rStatus = String(store.restaurant_status || store.status || '').trim().toLowerCase();
  if (rStatus === 'offline') return false;
  const isOnlineVal = Boolean(rStatus === 'online' || store.isOnline === true);
  if (!isOnlineVal) return false;

  // Must have valid non-dummy coordinates
  const coords = extractStoreCoordinates(store);
  if (!coords) return false;

  return true;
}

function buildNormalizedStorePayload(store, riderLat = null, riderLon = null, pendingOrdersCount = 0) {
  const coords = extractStoreCoordinates(store) || {
    latitude: Number(store.businessLatitude || store.latitude || 0),
    longitude: Number(store.businessLongitude || store.longitude || 0),
  };
  const sLat = coords.latitude || 0;
  const sLon = coords.longitude || 0;

  let distanceKm = null;
  let etaMinutes = null;
  if (
    riderLat &&
    riderLon &&
    isValidCoordinates(riderLat, riderLon) &&
    isValidCoordinates(sLat, sLon)
  ) {
    distanceKm = calculateHaversineDistanceKm(riderLat, riderLon, sLat, sLon);
    if (distanceKm !== null) {
      etaMinutes = Math.max(2, Math.round((distanceKm / 22) * 60) + 2);
    }
  }

  const storeId = String(store._id || store.id || store.restaurantId || store.supplierId || '');
  const category = resolveStoreCategory(store);

  return {
    id: storeId,
    _id: storeId,
    restaurantId: storeId,
    supplierId: storeId,
    userId: storeId,
    name: store.restaurantName || store.businessName || store.name || store.username || 'Store Partner',
    restaurantName: store.restaurantName || store.name || '',
    category,
    categoryName: category,
    businessCategoryName: store.businessCategoryName || category,
    businessType: store.businessType || store.business_type || category,
    partnerType: store.partnerType || 'SUPPLIER',
    address: resolveStoreAddress(store),
    latitude: sLat,
    longitude: sLon,
    businessLatitude: sLat,
    businessLongitude: sLon,
    distanceKm,
    etaMinutes,
    isOnline: Boolean(
      String(store.restaurant_status || '').toLowerCase() === 'online' || store.isOnline === true
    ) && String(store.restaurant_status || '').toLowerCase() !== 'offline',
    restaurant_status: store.restaurant_status || (store.isOnline ? 'online' : 'offline'),
    approvalStatus: String(store.approvalStatus || '').toUpperCase(),
    isActive: store.isActive !== false,
    isSuspended: Boolean(store.isSuspended),
    pendingOrdersCount: Number(pendingOrdersCount || 0),
    hasPendingOrder: Number(pendingOrdersCount || 0) > 0,
    hasGuaranteedOrder: Number(pendingOrdersCount || 0) > 0,
    profilePicture: store.profilePicture || store.image || '',
    coverImage: store.coverImage || '',
  };
}

/**
 * Emit synchronized real-time Socket.IO events for Customer, Delivery Partner & Admin screens.
 */
function emitStoreVisibilityEvent(io, store, eventHint = 'visibility') {
  if (!io || !store) return;
  const payload = buildNormalizedStorePayload(store);
  const eligible = isStoreEligibleForDiscovery(store);
  payload.eligible = eligible;
  payload.eventType = eventHint;

  if (eventHint === 'location') {
    io.emit('STORE_LOCATION_UPDATED', payload);
    io.emit('restaurant_location_updated', payload);
    io.emit('RESTAURANT_LOCATION_UPDATED', payload);
  }

  if (eligible) {
    io.emit('SUPPLIER_ONLINE', payload);
    io.emit('supplier_online', payload);
    io.emit('STORE_ONLINE', payload);
  } else {
    io.emit('SUPPLIER_OFFLINE', payload);
    io.emit('supplier_offline', payload);
    io.emit('STORE_OFFLINE', payload);
    io.emit('STORE_WENT_OFFLINE', payload);
  }

  io.emit('STORE_VISIBILITY_UPDATED', payload);
  io.emit('store_visibility_updated', payload);
  io.emit('CUSTOMER_STORE_LIST_UPDATED', payload);
  io.emit('HOTSPOTS_UPDATED', payload);
  io.emit('hotspots_updated', payload);
  io.emit('RESTAURANT_UPDATED', payload);
}

module.exports = {
  KNOWN_DUMMY_COORDS,
  isDummyCoordinates,
  isValidCoordinates,
  calculateHaversineDistanceKm,
  extractStoreCoordinates,
  resolveStoreCategory,
  resolveStoreAddress,
  isStoreEligibleForDiscovery,
  buildNormalizedStorePayload,
  emitStoreVisibilityEvent,
};

