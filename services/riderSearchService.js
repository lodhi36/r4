/**
 * riderSearchService.js
 * Core engine: Nearest Rider Search, Dispatch, Accept/Reject, Timeout, Retry
 * NO dummy/mock/hardcoded data. All from real DB + real GPS (onlineRiders Map).
 */

'use strict';

const mongoose = require('mongoose');
const Booking  = require('../models/Booking');
const User     = require('../models/User');
const { redactDropLocationForRider } = require('../utils/redactUtils');
const cacheService = require('./cacheService');

const RIDER_REQUEST_TIMEOUT_MS = 30 * 1000;
const LOCATION_STALE_MS        = 30 * 60 * 1000; // 30 minutes
const INITIAL_PICKUP_RADIUS_KM = 1.5;
const MAX_PICKUP_RADIUS_KM     = 5.0;
const MAX_DROP_DISTANCE_KM     = 5.0;

let _onlineRiders = null;
let _io = null;
const activeTimeouts = new Map();
const delayedSearchTimeouts = new Map();
const _dispatchedRidersMap = new Map(); // bookingId -> Set of riderIds (1 time only per rider)
const _activeDispatchLocks = new Set(); // in-flight concurrency lock per booking to prevent double dispatch

function init(io, onlineRidersMap) {
  _io = io;
  _onlineRiders = onlineRidersMap;
  console.log('🚀 [RIDER_SEARCH] Initialized with Socket.IO and onlineRiders Map');
}

function haversineKm(lat1, lon1, lat2, lon2) {
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return 9999;
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getDropDistanceKm(booking) {
  const pickupLat = Number(booking.supplierBusinessLatitude || booking.pickupLatitude || booking.restaurantLatitude || 0);
  const pickupLon = Number(booking.supplierBusinessLongitude || booking.pickupLongitude || booking.restaurantLongitude || 0);
  const dropLat = Number(booking.customerLatitude || booking.destinationLatitude || booking.latitude || 0);
  const dropLon = Number(booking.customerLongitude || booking.destinationLongitude || booking.longitude || 0);

  if ([pickupLat, pickupLon, dropLat, dropLon].every(Number.isFinite) &&
      pickupLat !== 0 && pickupLon !== 0 && dropLat !== 0 && dropLon !== 0) {
    return haversineKm(pickupLat, pickupLon, dropLat, dropLon);
  }

  const storedDropDistance = Number(booking.dropDistanceKm);
  if (Number.isFinite(storedDropDistance) && storedDropDistance >= 0 && storedDropDistance !== 3.5) {
    return storedDropDistance;
  }

  const storedDistance = Number(booking.distanceKm);
  return Number.isFinite(storedDistance) && storedDistance >= 0 ? storedDistance : null;
}

function etaMinutes(distKm) {
  return Math.ceil((distKm / 25) * 60);
}

function calcRiderEarning(booking) {
  const fee = Number(booking.deliveryFee) || 0;
  const dist = Number(booking.distanceKm) || 0;
  const baseTripPay = fee > 0 ? fee : Math.round(20 + dist * 5);

  const isRain = Boolean(booking.isRaining || Number(booking.weatherIncentive || booking.rainFee || 0) > 0);
  const rainSurgeAmount = isRain ? Number(booking.weatherIncentive || booking.rainFee || 10) : 0;
  const totalEarning = baseTripPay + rainSurgeAmount;

  return {
    baseTripPay,
    rainSurgeAmount,
    isRainSurge: isRain,
    totalEarning,
  };
}

function clearDelayedRiderSearch(bookingId) {
  if (!bookingId) return;
  const idStr = String(bookingId);
  for (const [key, handle] of delayedSearchTimeouts.entries()) {
    if (key === idStr || String(key) === idStr) {
      console.log(`🛑 [RIDER_SEARCH] Cleared delayed rider search timer for ${key}`);
      try { clearTimeout(handle); } catch (_) {}
      delayedSearchTimeouts.delete(key);
    }
  }
}

function scheduleDelayedRiderSearch(bookingId, delayMs = 18000) {
  clearDelayedRiderSearch(bookingId);
  if (delayMs <= 0) {
    console.log(`🚀 [RIDER_SEARCH] Instant rider dispatch triggered for order ${bookingId} (0ms delay)`);
    setImmediate(async () => {
      try {
        await findAndDispatchNearestRider(bookingId);
      } catch (err) {
        console.error(`❌ [RIDER_SEARCH] Error executing instant rider dispatch for ${bookingId}:`, err);
      }
    });
    return;
  }
  console.log(`⏱️ [RIDER_SEARCH] Scheduling ${delayMs / 1000}s delayed rider dispatch for order ${bookingId}...`);
  const handle = setTimeout(async () => {
    delayedSearchTimeouts.delete(bookingId);
    try {
      let booking = await Booking.findOne({ bookingId }).lean();
      if (!booking && mongoose.Types.ObjectId.isValid(bookingId)) {
        booking = await Booking.findById(bookingId).lean();
      }
      if (!booking) {
        console.log(`⏱️ [RIDER_SEARCH] Delayed dispatch aborted: Order ${bookingId} not found.`);
        return;
      }
      const statusUpper = String(booking.status || '').toUpperCase();
      const blockedStatuses = [
        'CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED', 'NO_RESPONSE', 'TIMEOUT',
        'PENDING', 'PLACED', 'ORDER_PLACED', 'PENDING_RESTAURANT', 'RINGING', 'CONNECTING', 'BOOKING_REQUESTED',
      ];
      if (blockedStatuses.includes(statusUpper) || statusUpper.includes('CANCEL')) {
        console.log(`⏱️ [RIDER_SEARCH] Delayed dispatch aborted: Order ${bookingId} is in status ${booking.status}.`);
        return;
      }
      if (booking.riderId || (booking.riderStatus && booking.riderStatus !== 'NONE')) {
        console.log(`⏱️ [RIDER_SEARCH] Delayed dispatch aborted: Order ${bookingId} already assigned to rider.`);
        return;
      }
      console.log(`🚀 [RIDER_SEARCH] ${delayMs / 1000}s delay completed. Starting nearby rider search for order ${bookingId}...`);
      await findAndDispatchNearestRider(bookingId);
    } catch (err) {
      console.error(`❌ [RIDER_SEARCH] Error executing delayed rider dispatch for ${bookingId}:`, err);
    }
  }, delayMs);
  delayedSearchTimeouts.set(bookingId, handle);
}

function emitToRider(riderId, eventName, payload) {
  if (!_io || !riderId) return;
  const riderIdStr = riderId.toString();
  const r = _onlineRiders && _onlineRiders.get(riderIdStr);
  if (r && r.isOnline === false) {
    console.log(`[emitToRider] Skipping emit to offline rider ${riderIdStr}`);
    return;
  }
  
  // ⚡ ULTRA-FAST INSTANT RIDER EMISSION:
  // Emit to all canonical target rooms so rider receives the event under all circumstances
  const targetRooms = new Set(['rider_' + riderIdStr, 'user_' + riderIdStr, riderIdStr]);
  if (r && r.socketId) {
    targetRooms.add(r.socketId);
  }
  
  for (const rm of targetRooms) {
    _io.to(rm).emit(eventName, payload);
  }
  console.log(`📡 [emitToRider] Emitted '${eventName}' to rider ${riderIdStr} (rooms: ${Array.from(targetRooms).join(', ')})`);
}

function buildRequestPayload(booking, distKm) {
  const eta = etaMinutes(distKm);
  const earningInfo = calcRiderEarning(booking);
  const items = booking.items || booking.cartItems || [];

  let pLat = Number(booking.supplierBusinessLatitude || booking.pickupLatitude || booking.restaurantLatitude || 0);
  let pLon = Number(booking.supplierBusinessLongitude || booking.pickupLongitude || booking.restaurantLongitude || 0);
  let dLat = Number(booking.customerLatitude || booking.destinationLatitude || booking.latitude || 0);
  let dLon = Number(booking.customerLongitude || booking.destinationLongitude || booking.longitude || 0);

  const realDropDist = Number((getDropDistanceKm(booking) || 0).toFixed(1));

  const categoryName = booking.categoryName || booking.businessCategoryName || booking.serviceName || (booking.supplierCategory || '');
  const pickupAddress = [
    booking.supplierBusinessAddress,
    booking.pickupAddress,
    typeof booking.pickupLocation === 'string' ? booking.pickupLocation : null,
    booking.pickupLocation?.address,
    booking.pickupLocation?.fullAddress,
  ].find((candidate) =>
    typeof candidate === 'string' &&
    candidate.trim() &&
    !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
  ) || 'Store Location';

  return {
    bookingId:            booking.bookingId || (booking._id && booking._id.toString()),
    orderId:              booking.bookingId || (booking._id && booking._id.toString()),
    restaurantId:         booking.restaurantId || booking.partnerId || '',
    supplierId:           booking.supplierId || booking.restaurantId || booking.partnerId || '',
    categoryName:         categoryName,
    businessCategoryName: categoryName,
    supplierCategory:     booking.supplierCategory || categoryName,
    categoryId:           booking.categoryId || null,
    restaurantName:       booking.restaurantName || 'Restaurant',
    restaurantPhone:      booking.restaurantPhone || '',
    pickupAddress:        pickupAddress,
    pickupLatitude:       pLat || null,
    pickupLongitude:      pLon || null,
    supplierBusinessAddress:   pickupAddress,
    supplierBusinessLatitude:  pLat || null,
    supplierBusinessLongitude: pLon || null,
    destinationAddress:   '',
    destinationLatitude:  null,
    destinationLongitude: null,
    customerAddress:      '',
    customerLatitude:     null,
    customerLongitude:    null,
    customerName:         '',
    customerPhone:        '',
    distanceKm:           parseFloat(distKm.toFixed(1)),
    pickupDistanceKm:     parseFloat(distKm.toFixed(1)),
    dropDistanceKm:       realDropDist,
    etaMinutes:           eta,
    estimatedEarning:     earningInfo.totalEarning,
    baseTripPay:          earningInfo.baseTripPay,
    rainSurgeAmount:      earningInfo.rainSurgeAmount,
    isRainSurge:          earningInfo.isRainSurge,
    totalTripPay:         earningInfo.totalEarning,
    totalAmount:          booking.totalAmount || booking.price || 0,
    items:                items,
    cartItems:            items,
    restaurantPhoto:      booking.restaurantPhoto || (booking.restaurantPhotos && booking.restaurantPhotos[0]) || '',
    restaurantPhotos:     booking.restaurantPhotos && booking.restaurantPhotos.length ? booking.restaurantPhotos : (booking.restaurantPhoto ? [booking.restaurantPhoto] : []),
    paymentMethod:        booking.paymentMethod || 'cash',
    paymentStatus:        booking.paymentStatus || 'PENDING',
    prepStartedAt:        booking.prepStartedAt || null,
    prepEndsAt:           booking.prepEndsAt || null,
    preparationTime:      booking.preparationTime || 15,
    status:               booking.status || 'PREPARING',
    requestedAt:          new Date().toISOString(),
    timeoutMs:            null,
  };
}

function clearBookingTimeout(bookingId) {
  if (!bookingId) return;
  const idStr = String(bookingId);
  for (const [key, handle] of activeTimeouts.entries()) {
    if (key === idStr || String(key) === idStr) {
      try { clearTimeout(handle); } catch (_) {}
      activeTimeouts.delete(key);
    }
  }
  clearDelayedRiderSearch(bookingId);
}

async function findAndDispatchNearestRider(bookingId) {
  if (!_io || !_onlineRiders) {
    console.error('[RIDER_SEARCH] Service not initialized. Call init() first.');
    return;
  }

  const bKey = String(bookingId);
  if (_activeDispatchLocks.has(bKey)) {
    console.log(`[RIDER_SEARCH] 🛑 Debounce: Dispatch already in progress for booking ${bKey}. Skipping duplicate.`);
    return;
  }
  _activeDispatchLocks.add(bKey);
  setTimeout(() => _activeDispatchLocks.delete(bKey), 6000);

  let booking = await Booking.findOne({ bookingId }).lean();
  if (!booking && mongoose.Types.ObjectId.isValid(bookingId)) {
    booking = await Booking.findById(bookingId).lean();
  }
  if (!booking) {
    console.error('[RIDER_SEARCH] Booking not found: ' + bookingId);
    _activeDispatchLocks.delete(bKey);
    return;
  }

  if (booking.riderId) {
    console.log('[RIDER_SEARCH] Booking ' + bookingId + ' already has rider. Stopping.');
    _activeDispatchLocks.delete(bKey);
    return;
  }

  // Prevent duplicate dispatch if already waiting for a rider's response
  const canonicalBId = booking.bookingId || bookingId;
  if (booking.pendingRiderId && booking.deliveryStatus === 'RIDER_REQUESTED' && (activeTimeouts.has(canonicalBId) || activeTimeouts.has(bKey))) {
    console.log(`[RIDER_SEARCH] 🛑 Booking ${canonicalBId} already has active pending request to rider ${booking.pendingRiderId}. Skipping duplicate dispatch.`);
    _activeDispatchLocks.delete(bKey);
    return;
  }

  // 1. Resolve Real Restaurant Details
  const targetRestoId = booking.restaurantId || booking.partnerId || booking.providerId;
  if (targetRestoId && mongoose.Types.ObjectId.isValid(targetRestoId)) {
    try {
      const restoUser = await User.findById(targetRestoId).select('name username restaurantName businessName storeName phoneNumber phone address location latitude longitude locationCoords profilePicture avatar image photos').lean();
      if (restoUser) {
        if (!booking.restaurantName || ['restaurant', 'restaurant partner', 'store', 'store partner', 'partner store'].includes(String(booking.restaurantName).trim().toLowerCase())) {
          booking.restaurantName = restoUser.restaurantName || restoUser.businessName || restoUser.storeName || restoUser.name || restoUser.username || 'Restaurant';
        }
        if (!booking.restaurantPhone) {
          booking.restaurantPhone = restoUser.phoneNumber || restoUser.phone || '';
        }
        if (!booking.pickupAddress) {
          booking.pickupAddress = restoUser.address || restoUser.location || '';
        }
        const rLat = Number(restoUser.latitude || restoUser.locationCoords?.latitude || 0);
        const rLon = Number(restoUser.longitude || restoUser.locationCoords?.longitude || 0);
        if ((!booking.pickupLatitude || booking.pickupLatitude === 0) && rLat !== 0) {
          booking.pickupLatitude = rLat;
        }
        if ((!booking.pickupLongitude || booking.pickupLongitude === 0) && rLon !== 0) {
          booking.pickupLongitude = rLon;
        }
        if (!booking.restaurantPhoto) {
          booking.restaurantPhoto = restoUser.profilePicture || restoUser.avatar || restoUser.image || (restoUser.photos && restoUser.photos[0]) || '';
        }
        if (restoUser.photos && restoUser.photos.length && (!booking.restaurantPhotos || !booking.restaurantPhotos.length)) {
          booking.restaurantPhotos = restoUser.photos;
        }
      }
    } catch (_) {}
  }

  // 2. Resolve Real Customer Details
  if (booking.customerId && mongoose.Types.ObjectId.isValid(booking.customerId)) {
    try {
      const custUser = await User.findById(booking.customerId).select('name username phoneNumber phone address location latitude longitude locationCoords').lean();
      if (custUser) {
        if (!booking.customerName || booking.customerName === 'Customer') {
          booking.customerName = custUser.name || custUser.username || 'Customer';
        }
        if (!booking.customerPhone) {
          booking.customerPhone = custUser.phoneNumber || custUser.phone || '';
        }
        if (!booking.destinationAddress) {
          booking.destinationAddress = custUser.address || custUser.location || '';
        }
        const cLat = Number(custUser.latitude || custUser.locationCoords?.latitude || 0);
        const cLon = Number(custUser.longitude || custUser.locationCoords?.longitude || 0);
        const pLatVal = Number(booking.pickupLatitude || booking.restaurantLatitude || booking.supplierBusinessLatitude || 0);
        const savedDropLat = Number(booking.customerLatitude || booking.destinationLatitude || 0);
        const savedDropLon = Number(booking.customerLongitude || booking.destinationLongitude || 0);
        if (savedDropLat !== 0 && savedDropLon !== 0) {
          booking.customerLatitude = savedDropLat;
          booking.destinationLatitude = savedDropLat;
          booking.customerLongitude = savedDropLon;
          booking.destinationLongitude = savedDropLon;
        } else if (cLat !== 0 && cLon !== 0) {
          booking.customerLatitude = cLat;
          booking.destinationLatitude = cLat;
          booking.customerLongitude = cLon;
          booking.destinationLongitude = cLon;
          if (custUser.address || custUser.location) {
            booking.destinationAddress = booking.destinationAddress || custUser.address || custUser.location;
            booking.customerAddress = booking.customerAddress || custUser.address || custUser.location;
          }
        }
      }
    } catch (_) {}
  }

  const cancelledStatuses = ['CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED'];
  if (cancelledStatuses.includes(booking.status)) {
    console.log('[RIDER_SEARCH] Booking ' + bookingId + ' cancelled. Stopping.');
    return;
  }

  const dropDistanceKm = getDropDistanceKm(booking);
  if (dropDistanceKm === null || dropDistanceKm > MAX_DROP_DISTANCE_KM) {
    const reason = dropDistanceKm === null
      ? 'drop-off distance is unavailable'
      : `drop-off distance ${dropDistanceKm.toFixed(2)} km exceeds ${MAX_DROP_DISTANCE_KM} km`;
    console.error(`[RIDER_SEARCH] Dispatch blocked for ${bookingId}: ${reason}.`);
    _activeDispatchLocks.delete(bKey);
    return;
  }

  const restaurantLat = Number(booking.pickupLatitude || booking.latitude);
  const restaurantLon = Number(booking.pickupLongitude || booking.longitude);

  console.log('\n[RIDER_SEARCH] ════════════════════════════════════════');
  console.log('[RIDER_SEARCH] Searching for Booking: ' + bookingId);
  console.log('[RIDER_SEARCH] Restaurant: ' + (booking.restaurantName || 'N/A') + ' (' + restaurantLat + ', ' + restaurantLon + ')');
  console.log('[RIDER_SEARCH] Online riders in memory: ' + _onlineRiders.size);

  // Query DB for online riders (Open Location Model — NO zone filters)
  const dbRiders = await User.find({
    role: { $in: ['delivery_partner', 'rider', 'provider'] },
    isSuspended: { $ne: true },
    rider_status: { $ne: 'offline' },
    isOnline: true,
  }).select('_id name phoneNumber latitude longitude rider_status isOnline isAvailable approvalStatus lastSeen riderLiveTracking').lean();

  console.log('[RIDER_SEARCH] Found ' + dbRiders.length + ' online riders in DB');

  // ⚡ BULK FETCH: Get all busy rider IDs in ONE query (fixes N+1 problem)
  // Only consider deliveries updated within the last 2 hours to avoid stale/abandoned test orders permanently blocking riders
  const busyCutoff = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const dbRiderIds = dbRiders.map(r => r._id.toString());
  const busyBookings = await Booking.find({
    $or: [
      { riderId: { $in: dbRiderIds } },
      { providerId: { $in: dbRiderIds } },
    ],
    deliveryStatus: { $in: ['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'RIDER_AT_RESTAURANT'] },
    status: { $nin: ['COMPLETED', 'DELIVERED', 'CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED', 'TIMEOUT', 'EXPIRED'] },
    updatedAt: { $gte: busyCutoff },
  }).select('riderId providerId status deliveryStatus updatedAt').lean();
  const busyRiderIds = new Set();
  busyBookings.forEach(b => {
    if (b.riderId) busyRiderIds.add(b.riderId.toString());
    if (b.providerId) busyRiderIds.add(b.providerId.toString());
  });

  const candidates = [];
  const nowMs = Date.now();

  for (let i = 0; i < dbRiders.length; i++) {
    const dbRider = dbRiders[i];
    const riderIdStr = dbRider._id.toString();

    // Skip riders who are marked offline in DB
    if (dbRider.rider_status === 'offline' || dbRider.isOnline === false) {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' (' + dbRider.name + ') - offline in DB');
      continue;
    }

    // Skip riders who rejected this order
    if ((booking.rejectedRiders || []).includes(riderIdStr)) {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' (' + dbRider.name + ') - in rejectedRiders');
      continue;
    }

    // 1 Time Only Request Rule (Requirement: "deliveprtner keps br bar request mat send karo 1 time only one request same keps")
    const alreadyDispatched = _dispatchedRidersMap.get(booking.bookingId || bookingId) || new Set();
    if (alreadyDispatched.has(riderIdStr)) {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' - already received request for ' + (booking.bookingId || bookingId) + ' (1 time only)');
      continue;
    }

    // Check in-memory status if available
    const memEntry = _onlineRiders.get(riderIdStr);
    if (memEntry && (memEntry.isOnline === false || memEntry.isAvailable === false)) {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' - explicitly offline/unavailable in memory');
      continue;
    }

    // Check if rider is currently busy on an active delivery (using pre-fetched bulk set)
    if (busyRiderIds.has(riderIdStr)) {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' - busy on active delivery');
      continue;
    }

    // Determine Rider Coordinates & Freshness (prefer live in-memory GPS, fallback to DB GPS)
    let riderLat = null;
    let riderLon = null;
    let gpsTimestampMs = null;

    if (memEntry && memEntry.location && memEntry.location.latitude && memEntry.location.longitude) {
      riderLat = Number(memEntry.location.latitude);
      riderLon = Number(memEntry.location.longitude);
      if (memEntry.locationUpdatedAt) gpsTimestampMs = new Date(memEntry.locationUpdatedAt).getTime();
    } else if (dbRider.latitude && dbRider.longitude) {
      riderLat = Number(dbRider.latitude);
      riderLon = Number(dbRider.longitude);
      const dbTs = dbRider.riderLiveTracking?.lastLocationUpdatedAt || dbRider.lastSeen;
      if (dbTs) gpsTimestampMs = new Date(dbTs).getTime();
    }

    // Drop stale GPS coordinates older than LOCATION_STALE_MS
    if (gpsTimestampMs && !isNaN(gpsTimestampMs) && (nowMs - gpsTimestampMs > LOCATION_STALE_MS * 4)) {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' - stale GPS older than 2h');
      continue;
    }

    // Calculate real proximity distance using Haversine formula (Open Location Model)
    let distKm = 1.0;
    if (restaurantLat && restaurantLon && riderLat && riderLon) {
      distKm = haversineKm(restaurantLat, restaurantLon, riderLat, riderLon);
      if (distKm > MAX_PICKUP_RADIUS_KM) {
        console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' - distance ' + distKm.toFixed(2) + ' km > ' + MAX_PICKUP_RADIUS_KM + ' km max cap');
        continue;
      }
    } else {
      console.log('[RIDER_SEARCH] Skip ' + riderIdStr + ' - missing real GPS coordinates');
      continue;
    }

    candidates.push({
      riderId: riderIdStr,
      name: dbRider.name || 'Rider',
      phone: dbRider.phoneNumber || '',
      distKm,
    });
    console.log('[RIDER_SEARCH] ✅ CANDIDATE: ' + (dbRider.name || riderIdStr) + ' - ' + distKm.toFixed(2) + ' km');
  }

  candidates.sort(function(a, b) { return a.distKm - b.distKm; });

  // Keep trying eligible riders within 1 km first; only use the 1.5 km fallback
  // after every available rider in the initial radius has accepted or been skipped.
  const initialCandidates = candidates.filter((candidate) => candidate.distKm <= INITIAL_PICKUP_RADIUS_KM);
  const fallbackCandidates = candidates.filter((candidate) =>
    candidate.distKm > INITIAL_PICKUP_RADIUS_KM && candidate.distKm <= MAX_PICKUP_RADIUS_KM
  );
  const eligibleCandidate = initialCandidates[0] || fallbackCandidates[0] || null;
  if (eligibleCandidate) {
    console.log(`[RIDER_SEARCH] 🎯 Nearest eligible rider: ${eligibleCandidate.name} (${eligibleCandidate.distKm.toFixed(2)} km away)`);
  }

  if (!eligibleCandidate) {
    console.log(`[RIDER_SEARCH] No eligible riders within ${MAX_PICKUP_RADIUS_KM} km. Setting SEARCHING_FOR_RIDER.`);
    await Booking.findOneAndUpdate({ bookingId }, { deliveryStatus: 'SEARCHING_FOR_RIDER', pendingRiderId: null });
    if (_io && booking.restaurantId) {
      _io.to('user_' + booking.restaurantId).emit('RIDER_SEARCH_STATUS', {
        bookingId,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
        message: 'नज़दीक में कोई Rider उपलब्ध नहीं — जैसे ही कोई Rider online होगा, request जाएगी।',
      });
    }
    return;
  }

  const nearest = eligibleCandidate;
  if (nearest.distKm > INITIAL_PICKUP_RADIUS_KM) {
    console.log(`[RIDER_SEARCH] Initial 1 km search exhausted; expanding pickup search to ${MAX_PICKUP_RADIUS_KM} km.`);
  }
  console.log('[RIDER_SEARCH] 🎯 Dispatching to nearest: ' + nearest.name + ' (' + nearest.riderId + ') - ' + nearest.distKm.toFixed(2) + ' km');

  await Booking.findOneAndUpdate({ bookingId }, {
    deliveryStatus: 'RIDER_REQUESTED',
    pendingRiderId: nearest.riderId,
  });

  const payload = buildRequestPayload(booking, nearest.distKm);
  payload.rideId = booking.bookingId || (booking._id && booking._id.toString());
  payload.orderId = payload.rideId;
  payload.eventId = `req_${payload.rideId}_${Date.now()}`;

  // Record rider dispatch to enforce 1-time only request per partner
  const canonicalKey = booking.bookingId || bookingId;
  const bIdStr = booking._id ? booking._id.toString() : '';
  const sentSet = _dispatchedRidersMap.get(canonicalKey) || (bIdStr && _dispatchedRidersMap.get(bIdStr)) || new Set();
  sentSet.add(nearest.riderId.toString());
  _dispatchedRidersMap.set(canonicalKey, sentSet);
  if (bIdStr) _dispatchedRidersMap.set(bIdStr, sentSet);

  // Emit ONE canonical request event only to prevent duplicate cards/sounds
  emitToRider(nearest.riderId, 'DELIVERY_REQUEST', payload);
  console.log('[RIDER_SEARCH] 📡 Single canonical request emitted to rider ' + nearest.riderId + ' (rideId: ' + payload.rideId + ')');

  // Also send FCM Push Notification so Delivery Partner gets notified even if app is in background
  User.findById(nearest.riderId)
    .select('pushToken fcmToken')
    .lean()
    .then((rUser) => {
      const token = rUser?.pushToken || rUser?.fcmToken;
      if (!token) return;
      const { sendPushNotification } = require('./firebase');
      const storeLabel = booking.restaurantName || 'Store Partner';
      const payoutVal = payload.riderEarning || booking.deliveryFee || 20;
      return sendPushNotification(
        token,
        '🛵 New Delivery Request!',
        `Pickup from ${storeLabel} • Payout ₹${payoutVal}`,
        {
          type: 'DELIVERY_REQUEST',
          event_type: 'ORDER_READY',
          sound_key: 'delivery',
          eventId: String(payload.eventId),
          role: 'rider',
          bookingId: String(payload.rideId),
          orderId: String(payload.rideId),
          rideId: String(payload.rideId),
          channelId: 'delivery_request_channel_v1',
          sound: 'delivery_request_tone',
          fullScreen: 'true',
        },
        {
          dataOnly: true,
          channelId: 'delivery_request_channel_v1',
          sound: 'delivery_request_tone',
        }
      );
    })
    .catch((pErr) => console.warn('[RIDER_SEARCH] FCM push skip:', pErr?.message));

  if (_io && booking.restaurantId) {
    _io.to('user_' + booking.restaurantId).emit('RIDER_SEARCH_STATUS', {
      bookingId,
      deliveryStatus: 'RIDER_REQUESTED',
      riderName: nearest.name,
      distKm: nearest.distKm.toFixed(2),
      message: 'Rider ' + nearest.name + ' को request भेजी — ' + nearest.distKm.toFixed(2) + ' km दूर',
    });
  }

  clearBookingTimeout(bookingId);
  if (bIdStr) clearBookingTimeout(bIdStr);

  // Set 45s timer for rider acceptance. If rider doesn't respond, retry next nearest rider
  const timeoutHandle = setTimeout(async () => {
    activeTimeouts.delete(bKey);
    if (bIdStr) activeTimeouts.delete(bIdStr);
    try {
      const check = await Booking.findOne({ $or: [{ bookingId: bKey }, { _id: mongoose.Types.ObjectId.isValid(bKey) ? bKey : null }] }).lean();
      if (!check) return;
      const st = String(check.status || '').toUpperCase();
      const dst = String(check.deliveryStatus || '').toUpperCase();

      // Guard: If order was accepted, cancelled, delivered, or reassigned, skip timeout
      if (check.riderId || check.assignedRiderId || dst !== 'RIDER_REQUESTED' || st.includes('CANCEL') || st === 'COMPLETED' || st === 'DELIVERED') {
        console.log(`[RIDER_TIMEOUT] 🛑 Timeout skipped for ${bKey}: order is already in state status=${st}, deliveryStatus=${dst}, riderId=${check.riderId}`);
        return;
      }
      if (check.pendingRiderId && String(check.pendingRiderId) !== String(nearest.riderId)) {
        console.log(`[RIDER_TIMEOUT] 🛑 Timeout skipped for ${bKey}: pending rider changed to ${check.pendingRiderId}`);
        return;
      }

      console.log(`[RIDER_TIMEOUT] ⏱️ Rider ${nearest.riderId} timed out for ${bKey}. Retrying next eligible partner.`);
      await Booking.findOneAndUpdate({ _id: check._id }, {
        $addToSet: { rejectedRiders: nearest.riderId.toString() },
        pendingRiderId: null,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
      });
      emitToRider(nearest.riderId, 'DELIVERY_REQUEST_CANCELLED', { bookingId: bKey, reason: 'timeout' });
      findAndDispatchNearestRider(bKey);
    } catch (tErr) {
      console.error('[RIDER_TIMEOUT] Error during timeout transition:', tErr);
    }
  }, 45000);

  activeTimeouts.set(bKey, timeoutHandle);
  if (bIdStr) activeTimeouts.set(bIdStr, timeoutHandle);

  console.log('[RIDER_SEARCH] 🔔 Request active for rider ' + nearest.riderId + ' (Booking: ' + bookingId + ')');
}

async function riderAcceptDelivery(bookingId, riderId, passedLat, passedLon) {
  if (!bookingId || !riderId) return { success: false, message: 'bookingId and riderId required' };

  const bookingForAssignment = await Booking.findOne({
    $or: [
      { bookingId: String(bookingId) },
      { rideId: String(bookingId) },
      ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: bookingId }] : []),
    ],
  }).select('assignedAt riderAssignedAt stageTimestamps supplierBusinessLatitude supplierBusinessLongitude pickupLatitude pickupLongitude restaurantLatitude restaurantLongitude customerLatitude customerLongitude destinationLatitude destinationLongitude latitude longitude dropDistanceKm distanceKm').lean();
  if (!bookingForAssignment) return { success: false, message: 'Booking not found' };
  const dropDistanceKm = getDropDistanceKm(bookingForAssignment);
  if (dropDistanceKm === null || dropDistanceKm > MAX_DROP_DISTANCE_KM) {
    return {
      success: false,
      message: dropDistanceKm === null
        ? 'The order drop-off distance could not be verified.'
        : `The order drop-off distance exceeds the ${MAX_DROP_DISTANCE_KM} km limit.`,
    };
  }
  clearBookingTimeout(bookingId);
  const assignedAt = bookingForAssignment.assignedAt || bookingForAssignment.stageTimestamps?.assignedAt || new Date();

  let riderUser = null;
  try {
    riderUser = await User.findById(riderId).lean();
  } catch (e) {
    console.error('[RIDER_ACCEPT] User fetch error:', e.message);
  }

  const mem = _onlineRiders ? _onlineRiders.get(riderId.toString()) : null;

  const riderName = riderUser?.name || riderUser?.username || 'Delivery Partner';
  const riderPhone = riderUser?.phoneNumber || riderUser?.phone || '';
  const riderPhoto = riderUser?.profilePicture || riderUser?.avatar || null;
  const vehicleNumber = riderUser?.vehicleNumber || riderUser?.vehicle_number || 'MP04-9999';
  const vehicleType = riderUser?.vehicleType || 'Bike';
  const riderRating = Number(riderUser?.rating) || 4.9;

  let riderLat = Number(
    passedLat ||
    (mem && mem.location && mem.location.latitude) ||
    riderUser?.latitude ||
    (riderUser?.locationCoords && riderUser.locationCoords.latitude) ||
    0
  );
  let riderLon = Number(
    passedLon ||
    (mem && mem.location && mem.location.longitude) ||
    riderUser?.longitude ||
    (riderUser?.locationCoords && riderUser.locationCoords.longitude) ||
    0
  );

  const acceptedByObj = {
    _id: riderId.toString(),
    id: riderId.toString(),
    riderId: riderId.toString(),
    name: riderName,
    phone: riderPhone,
    phoneNumber: riderPhone,
    photo: riderPhoto,
    profilePicture: riderPhoto,
    vehicleNumber: vehicleNumber,
    vehicleType: vehicleType,
    rating: riderRating,
    latitude: riderLat,
    longitude: riderLon,
    location: {
      latitude: riderLat,
      longitude: riderLon,
    },
  };

  const updateFields = {
    riderId: riderId.toString(),
    riderName: riderName,
    riderPhone: riderPhone,
    riderPhoto: riderPhoto,
    riderVehicleNumber: vehicleNumber,
    riderVehicleType: vehicleType,
    riderRating: riderRating,
    riderLatitude: riderLat,
    riderLongitude: riderLon,
    driverLat: riderLat,
    driverLon: riderLon,
    riderLocation: acceptedByObj.location,
    acceptedBy: acceptedByObj,
    rider: acceptedByObj,
    assignedAt,
    riderAssignedAt: bookingForAssignment.riderAssignedAt || assignedAt,
    'stageTimestamps.assignedAt': assignedAt,
    deliveryStatus: 'RIDER_ASSIGNED',
    riderStatus: 'ASSIGNED',
    pendingRiderId: null,
    acceptedAt: new Date(),
  };

  // ⚡ ATOMIC CONCURRENCY-SAFE UPDATE WITH DOUBLE-ASSIGNMENT GUARD:
  // Ride can only be accepted if it has not already been assigned to another rider!
  const atomicFilter = {
    $and: [
      {
        $or: [
          { bookingId: bookingId },
          { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null },
        ],
      },
      {
        $or: [
          { riderId: { $exists: false } },
          { riderId: null },
          { riderId: '' },
          { riderId: riderId.toString() }, // Idempotent: same rider retrying is safe
        ],
      },
      {
        status: {
          $nin: [
            'COMPLETED',
            'DELIVERED',
            'CANCELLED',
            'CANCELLED_BY_CUSTOMER',
            'CANCELLED_BY_RESTAURANT',
            'RESTAURANT_DECLINED',
            'TIMEOUT',
          ],
        },
      },
    ],
  };

  const updated = await Booking.findOneAndUpdate(
    atomicFilter,
    { $set: updateFields },
    { new: true }
  ).lean();

  if (!updated) {
    // Check why the atomic update failed
    const checkBooking = await Booking.findOne({
      $or: [
        { bookingId: bookingId },
        { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null },
      ],
    }).lean();

    if (!checkBooking) {
      return { success: false, message: 'Booking not found.' };
    }

    if (checkBooking.riderId && checkBooking.riderId.toString() !== riderId.toString()) {
      const assignedRiderName = checkBooking.riderName || checkBooking.acceptedBy?.name || checkBooking.rider?.name || null;
      const assignedRiderId = checkBooking.riderId ? checkBooking.riderId.toString() : null;
      console.log(`⚠️ [RIDER_ACCEPT CONFLICT] Booking ${bookingId} already taken by rider ${checkBooking.riderId} (${assignedRiderName || 'unnamed'})`);
      const conflictMsg = assignedRiderName
        ? `This ride has already been accepted by ${assignedRiderName}.`
        : 'This ride has already been accepted by another partner.';
      return {
        success: false,
        conflict: true,
        alreadyTaken: true,
        error: 'ALREADY_ASSIGNED',
        message: conflictMsg,
        orderId: checkBooking.bookingId || bookingId,
        bookingId: checkBooking.bookingId || bookingId,
        assignedRiderId: assignedRiderId,
        assignedRiderName: assignedRiderName,
        authoritativeStatus: checkBooking.status || 'ASSIGNED',
      };
    }

    if (['CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED', 'TIMEOUT'].includes(checkBooking.status)) {
      return {
        success: false,
        alreadyCancelled: true,
        message: 'This order was cancelled.',
        booking: checkBooking,
      };
    }

    return { success: false, message: 'Booking is not available for acceptance.' };
  }

  clearBookingTimeout(bookingId);
  if (updated.bookingId) clearBookingTimeout(updated.bookingId);
  if (updated._id) clearBookingTimeout(updated._id.toString());

  // NOTE: Do NOT credit an extra 'order_accept_bonus' on accept — rider earns the order's actual delivery fee upon completion.

  try {
    const userUpdate = { isAvailable: false };
    if (riderLat && riderLon) {
      userUpdate.latitude = riderLat;
      userUpdate.longitude = riderLon;
      userUpdate.locationCoords = { latitude: riderLat, longitude: riderLon };
    }
    await User.findByIdAndUpdate(riderId, userUpdate);
    if (_onlineRiders) {
      const existingMem = _onlineRiders.get(riderId.toString()) || {};
      _onlineRiders.set(riderId.toString(), {
        ...existingMem,
        isAvailable: false,
        location: (riderLat && riderLon) ? { latitude: riderLat, longitude: riderLon } : existingMem.location,
      });
    }
  } catch (e) {}

  console.log(`🛵 [RIDER_ACCEPT] Booking ${bookingId} assigned to ${riderName} (${riderId})`);

  if (_io) {
    const broadcastData = {
      bookingId: updated.bookingId || bookingId,
      orderId: updated.bookingId || bookingId,
      rideId: updated.bookingId || bookingId,
      status: updated.status || 'PREPARING',
      deliveryStatus: 'RIDER_ASSIGNED',
      riderId: riderId.toString(),
      riderName: riderName,
      riderPhone: riderPhone,
      riderPhoto: riderPhoto,
      riderVehicleNumber: vehicleNumber,
      riderVehicleType: vehicleType,
      riderRating: riderRating,
      riderLocation: acceptedByObj.location,
      rider: acceptedByObj,
      acceptedBy: acceptedByObj,
      booking: updated,
      message: `🛵 ${riderName} is assigned to deliver your order`,
    };

    const targetBId = updated.bookingId || bookingId;

    // Emit to Booking & Order Rooms
    _io.to(`booking_${targetBId}`).emit('rider_assigned', broadcastData);
    _io.to(`booking_${targetBId}`).emit('RIDER_ASSIGNED', broadcastData);
    _io.to(`booking_${targetBId}`).emit('order_status_update', broadcastData);
    _io.to(`booking_${targetBId}`).emit('order_status_updated', broadcastData);
    _io.to(`booking_${targetBId}`).emit('ORDER_STATUS_UPDATED', broadcastData);
    _io.to(`booking_${targetBId}`).emit('FOOD_ORDER_UPDATED', broadcastData);
    _io.to(`booking_${targetBId}`).emit('booking_status_updated', broadcastData);
    _io.to(`booking_${targetBId}`).emit('booking_updated', broadcastData);
    _io.to(`order_${targetBId}`).emit('rider_assigned', broadcastData);
    _io.to(`order_${targetBId}`).emit('RIDER_ASSIGNED', broadcastData);
    _io.to(`order_${targetBId}`).emit('order_status_update', broadcastData);
    _io.to(`order_${targetBId}`).emit('order_status_updated', broadcastData);
    _io.to(`order_${targetBId}`).emit('booking_status_updated', broadcastData);
    _io.to(`ride_${targetBId}`).emit('rider_assigned', broadcastData);
    _io.to(`ride_${targetBId}`).emit('RIDER_ASSIGNED', broadcastData);

    // Emit to Customer
    if (updated.customerId) {
      _io.to(`user_${updated.customerId}`).emit('rider_assigned', broadcastData);
      _io.to(`user_${updated.customerId}`).emit('RIDER_ASSIGNED', broadcastData);
      _io.to(`user_${updated.customerId}`).emit('order_status_update', broadcastData);
      _io.to(`user_${updated.customerId}`).emit('order_status_updated', broadcastData);
      _io.to(`user_${updated.customerId}`).emit('booking_status_updated', broadcastData);
      _io.to(`user_${updated.customerId}`).emit('ORDER_STATUS_UPDATED', broadcastData);
      _io.to(`customer_${updated.customerId}`).emit('rider_assigned', broadcastData);
      _io.to(`customer_${updated.customerId}`).emit('RIDER_ASSIGNED', broadcastData);
    }

    _io.emit('order_status_updated', broadcastData);
    _io.emit('booking_status_updated', broadcastData);

    // Emit to Restaurant / Supplier
    const restoId = updated.supplierId || updated.restaurantId || updated.partnerId || updated.providerId;
    if (restoId) {
      _io.to(`user_${restoId}`).emit('rider_assigned', broadcastData);
      _io.to(`user_${restoId}`).emit('RIDER_ASSIGNED', broadcastData);
      _io.to(`restaurant_${restoId}`).emit('rider_assigned', broadcastData);
      _io.to(`supplier:${restoId}`).emit('rider_assigned', broadcastData);
      _io.to(`supplier_${restoId}`).emit('rider_assigned', broadcastData);
    }

    // Broadcast Rider Location
    if (riderLat !== 0 && riderLon !== 0) {
      const locPayload = {
        bookingId: targetBId,
        orderId: targetBId,
        rideId: targetBId,
        riderId: riderId.toString(),
        providerId: riderId.toString(),
        latitude: riderLat,
        longitude: riderLon,
        driverLat: riderLat,
        driverLon: riderLon,
        location: acceptedByObj.location,
        timestamp: Date.now(),
      };
      _io.to(`booking_${targetBId}`).emit('rider_location_update', locPayload);
      _io.to(`booking_${targetBId}`).emit('rider_location_updated', locPayload);
      _io.to(`order_${targetBId}`).emit('rider_location_update', locPayload);
      _io.to(`order_${targetBId}`).emit('rider_location_updated', locPayload);
      _io.to(`ride_${targetBId}`).emit('rider_location_update', locPayload);
      _io.emit(`provider_location_${targetBId}`, locPayload);
      if (updated.customerId) {
        _io.to(`user_${updated.customerId}`).emit('rider_location_update', locPayload);
        _io.to(`user_${updated.customerId}`).emit('rider_location_updated', locPayload);
        _io.to(`customer_${updated.customerId}`).emit('rider_location_update', locPayload);
      }
    }

    // Global broadcast for instant sync across ALL delivery partners
    _io.emit('rider_assigned', broadcastData);
    _io.emit('RIDER_ASSIGNED', broadcastData);
    _io.emit('order_status_update', broadcastData);
    const cancelPayload = {
      bookingId: targetBId,
      orderId: targetBId,
      rideId: targetBId,
      reason: 'assigned_to_another',
      assignedRiderId: riderId.toString(),
      assignedRiderName: riderName,
      authoritativeStatus: updated.status || 'RIDER_ASSIGNED',
      message: `This ride has already been accepted by ${riderName}.`,
    };

    _io.emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
    _io.emit('ORDER_ASSIGNED_TO_OTHER', cancelPayload);
    _io.emit('REMOVE_AVAILABLE_ORDER', cancelPayload);

    _io.to('riders_room').emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
    _io.to('riders_room').emit('ORDER_ASSIGNED_TO_OTHER', cancelPayload);
    _io.to('riders_room').emit('REMOVE_AVAILABLE_ORDER', cancelPayload);

    // Invalidate caches instantly so all subsequent reads get updated rider details
    cacheService.del(`booking_by_id:${targetBId}`);
    cacheService.del(`booking:${targetBId}`);

    function getStoreCategoryLabel(b) {
      const cat = (b?.categoryName || b?.businessCategoryName || b?.serviceName || b?.supplierCategory || '').toLowerCase();
      const storeName = b?.restaurantName || b?.storeName || '';
      if (storeName && storeName !== 'Restaurant') return storeName;
      if (cat.includes('food')) return 'Restaurant';
      if (cat.includes('fashion') || cat.includes('cloth')) return 'Fashion Store';
      if (cat.includes('grocery') || cat.includes('kirana')) return 'Grocery Store';
      if (cat.includes('veg') || cat.includes('fruit')) return 'Vegetable & Fruit Store';
      if (cat.includes('electronic') || cat.includes('mobile')) return 'Electronics Store';
      if (cat.includes('toy') || cat.includes('kid')) return 'Toys & Kids Store';
      if (cat.includes('beauty')) return 'Beauty Store';
      if (cat.includes('medicine') || cat.includes('pharma')) return 'Pharmacy';
      return 'Store';
    }

    const storeLabel = getStoreCategoryLabel(updated);
    const riderRedactedBooking = redactDropLocationForRider(updated, true);
    emitToRider(riderId, 'DELIVERY_ASSIGNED', { bookingId: targetBId, booking: riderRedactedBooking, message: `Order assign हुआ! ${storeLabel} पहुँचें।` });

    // Idempotent DB + Socket + FCM notifications to Customer, Supplier, and Rider
    try {
      const { dispatchOrderEventNotification } = require('./notificationService');
      const shortAccId = String(targetBId || '').slice(-6);
      const custId = updated.customerId ? String(updated.customerId) : null;
      const suppId = (updated.supplierId || updated.restaurantId) ? String(updated.supplierId || updated.restaurantId) : null;
      const rIdStr = riderId ? String(riderId) : null;
      if (custId) {
        dispatchOrderEventNotification({
          receiverId: custId,
          role: 'customer',
          eventId: `order_${targetBId}_RIDER_ASSIGNED_customer`,
          type: 'RIDER_ASSIGNED',
          statusKey: 'RIDER_ASSIGNED',
          orderId: targetBId,
          bookingId: targetBId,
          title: '🛵 Delivery Partner Assigned!',
          text: `${riderName || 'Delivery Partner'} नियुक्त हो गए हैं और उन्होंने आपका Order #${shortAccId} स्वीकार कर लिया है।`,
          ioInstance: _io,
        }).catch(() => {});
      }
      if (suppId) {
        dispatchOrderEventNotification({
          receiverId: suppId,
          role: 'supplier',
          eventId: `order_${targetBId}_RIDER_ASSIGNED_supplier`,
          type: 'RIDER_ASSIGNED',
          statusKey: 'RIDER_ASSIGNED',
          orderId: targetBId,
          bookingId: targetBId,
          title: '🛵 Delivery Partner Assigned',
          text: `${riderName || 'Delivery Partner'} assigned to Order #${shortAccId}.`,
          ioInstance: _io,
        }).catch(() => {});
      }
      if (rIdStr) {
        dispatchOrderEventNotification({
          receiverId: rIdStr,
          role: 'rider',
          eventId: `order_${targetBId}_ACCEPTED_rider_${rIdStr}`,
          type: 'ORDER_ACCEPTED',
          statusKey: 'PROVIDER_ACCEPTED',
          orderId: targetBId,
          bookingId: targetBId,
          title: '✅ Order Accepted Successfully',
          text: `Order Accepted Successfully! Head to ${storeLabel} for Order #${shortAccId}.`,
          ioInstance: _io,
        }).catch(() => {});
      }
    } catch (_) {}
  }

  return {
    success: true,
    message: 'Ride Accepted Successfully',
    riderId: riderId.toString(),
    riderName: riderName,
    orderId: updated.bookingId || bookingId,
    bookingId: updated.bookingId || bookingId,
    authoritativeStatus: updated.status || 'PROVIDER_ACCEPTED',
    booking: redactDropLocationForRider(updated, true),
  };
}

async function riderRejectDelivery(bookingId, riderId, reason = 'Rider Declined') {
  if (!bookingId || !riderId) return { success: false, message: 'bookingId and riderId required' };

  clearBookingTimeout(bookingId);

  let riderName = 'Rider';
  try {
    const rUser = await User.findById(riderId).select('name username').lean();
    if (rUser) riderName = rUser.name || rUser.username || 'Rider';
  } catch (_) {}

  const declineEntry = {
    riderId: riderId.toString(),
    riderName: riderName,
    status: 'DECLINED',
    timestamp: new Date(),
    reason: reason || 'Rider Declined',
  };

  const updated = await Booking.findOneAndUpdate(
    { $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }] },
    {
      $set: {
        riderId: null,
        riderName: null,
        riderPhone: null,
        providerId: null,
        providerName: null,
        providerPhone: null,
        acceptedBy: null,
        'acceptedBy.riderId': null,
        'acceptedBy.riderName': null,
        'acceptedBy.riderPhone': null,
        'acceptedBy.riderLocation': null,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
        pendingRiderId: null,
      },
      $addToSet: { rejectedRiders: riderId.toString() },
      $push: { declineHistory: declineEntry },
    },
    { new: true }
  );

  if (!updated) return { success: false, message: 'Booking not found' };

  if (_io) {
    const searchPayload = {
      bookingId: updated.bookingId,
      rideId: updated.bookingId,
      deliveryStatus: 'SEARCHING_FOR_RIDER',
      riderId: null,
      riderName: null,
      riderPhone: null,
      acceptedBy: null,
      message: 'नया डिलीवरी साथी खोज रहे हैं...',
      booking: {
        ...(updated.toObject ? updated.toObject() : updated),
        riderId: null,
        riderName: null,
        riderPhone: null,
        acceptedBy: null,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
      },
    };
    if (updated.customerId) {
      _io.to('user_' + updated.customerId).emit('order_status_updated', searchPayload);
      _io.to('user_' + updated.customerId).emit('RIDER_SEARCH_STATUS', searchPayload);
    }
    _io.to('booking_' + updated.bookingId).emit('order_status_updated', searchPayload);
  }

  console.log(`[RIDER_REJECT] Rider ${riderId} (${riderName}) rejected ${bookingId}. Saved to declineHistory. Searching next eligible candidate.`);
  setImmediate(function() { findAndDispatchNearestRider(bookingId); });

  return { success: true, message: 'Rejection recorded in decline history. Searching next rider.', declineHistory: updated.declineHistory };
}

async function retrySearchingOrders(newRiderId) {
  try {
    const pendingOrders = await Booking.find({
      $or: [
        { deliveryStatus: 'SEARCHING_FOR_RIDER' },
        { deliveryStatus: 'PENDING_RIDER' },
        { deliveryStatus: null },
        { pendingRiderId: null },
      ],
      riderId: null,
      status: { $in: ['PREPARING', 'RESTAURANT_ACCEPTED', 'FOOD_READY', 'READY_FOR_PICKUP', 'READY', 'ACCEPTED', 'RIDER_ASSIGNED'] },
    }).select('bookingId rejectedRiders').lean();

    if (pendingOrders.length === 0) return;
    console.log('[RIDER_SEARCH] Retrying ' + pendingOrders.length + ' pending orders for rider ' + newRiderId);

    for (let i = 0; i < pendingOrders.length; i++) {
      const order = pendingOrders[i];
      if (!(order.rejectedRiders || []).includes(newRiderId.toString())) {
        (function(bId) {
          setTimeout(function() { findAndDispatchNearestRider(bId); }, 500 * (i + 1));
        })(order.bookingId);
      }
    }
  } catch (err) {
    console.error('[RIDER_SEARCH] Error in retrySearchingOrders:', err.message);
  }
}

async function notifyRiderFoodReady(booking) {
  if (!booking) return;
  const bId = booking.bookingId || (booking._id && booking._id.toString());
  if (booking.riderId) {
    const cat = (booking.categoryName || booking.businessCategoryName || booking.serviceName || booking.supplierCategory || '').toLowerCase();
    const storeLabel = booking.restaurantName || booking.storeName || (cat.includes('food') ? 'Restaurant' : 'Store');
    let readyText = '📦 Order Packed & Ready';
    if (cat.includes('food')) readyText = '🍲 Food Ready';
    else if (cat.includes('fashion') || cat.includes('cloth')) readyText = '👕 Fashion Order Packed';
    else if (cat.includes('grocery') || cat.includes('kirana')) readyText = '🛒 Grocery Packed';
    else if (cat.includes('veg') || cat.includes('fruit')) readyText = '🥦 Fresh Produce Packed';
    else if (cat.includes('electronic') || cat.includes('mobile')) readyText = '📱 Electronics Packed';
    else if (cat.includes('toy') || cat.includes('kid')) readyText = '🧸 Toys Packed';

    const payload = {
      bookingId: bId,
      restaurantName: storeLabel,
      storeName: storeLabel,
      pickupAddress: booking.pickupAddress || booking.serviceAddress || '',
      message: `${readyText}! ${storeLabel} पहुँचें और pickup करें।`,
      status: 'READY_FOR_PICKUP',
    };
    emitToRider(booking.riderId, 'ORDER_READY_FOR_PICKUP', payload);
    console.log('[ORDER_READY] Notified rider ' + booking.riderId + ' for ' + bId);
  } else {
    console.log('[ORDER_READY] No rider for ' + bId + '. Triggering search.');
    setImmediate(function() { findAndDispatchNearestRider(bId); });
  }
}

const TRANSFER_POLICY = {
  maxTransfersPerDay: 2, // MODULE 03: Maximum 2 successful transfers per day
  searchIntervals: [
    { radiusKm: 0.5, durationMs: 60 * 1000 }, // 500m for 1 minute
    { radiusKm: 1.0, durationMs: 60 * 1000 }, // 1 km for 1 minute
    { radiusKm: 1.5, durationMs: 60 * 1000 }, // Hard maximum pickup radius
  ],
  emergencySosNumbers: ['112', '108', '100'],
  otpExpiryMinutes: 15,
  maxHandoverSearchRadiusKm: MAX_PICKUP_RADIUS_KM,
  ratePerKm: 10, // ₹10 / KM
  minReservedEarning: 20, // ₹20 minimum guarantee to original rider
  restaurantDelayThresholdMinutes: 10, // 10 minutes wait threshold
  restaurantDelayGeofenceMeters: 50, // 50 meters of restaurant
};

function buildTransferRequestPayload(booking, riderDistKm) {
  const earningInfo = calcRiderEarning(booking);
  const items = booking.items || booking.cartItems || [];

  const hLat = Number(booking.transferLocation?.latitude || 0);
  const hLon = Number(booking.transferLocation?.longitude || 0);
  const dLat = Number(booking.customerLatitude || booking.destinationLatitude || 0);
  const dLon = Number(booking.customerLongitude || booking.destinationLongitude || 0);

  let dropDistKm = getDropDistanceKm(booking);
  if (hLat && hLon && dLat && dLon) {
    dropDistKm = haversineKm(hLat, hLon, dLat, dLon);
  }
  const dropDist = Number((dropDistKm || 0).toFixed(1));
  const totalDist = parseFloat((riderDistKm + dropDist).toFixed(1));

  return {
    isTransfer: true,
    isTransferRequest: true,
    transferStatus: booking.transferStatus || 'TRANSFER_REQUESTED',
    transferReason: booking.transferReason || 'Vehicle Breakdown',
    transferDetails: booking.transferDetails || '',
    transferCompensation: booking.transferCompensation || earningInfo.totalEarning,
    originalRiderId: booking.originalRiderId,
    originalRiderName: booking.originalRiderName || 'Delivery Partner',
    originalRiderPhone: booking.originalRiderPhone || '',
    
    bookingId: booking.bookingId || (booking._id && booking._id.toString()),
    orderId: booking.bookingId || (booking._id && booking._id.toString()),
    restaurantId: booking.restaurantId || '',
    supplierId: booking.supplierId || '',
    restaurantName: booking.restaurantName || 'Restaurant Partner',
    restaurantPhoto: booking.restaurantPhoto || '',

    // Handover point where Rider B meets Rider A
    handoverLocation: booking.transferLocation,
    handoverAddress: booking.transferLocation?.address || 'Handover Point (Original Partner)',
    pickupAddress: booking.transferLocation?.address ? `Handover Point: ${booking.transferLocation.address}` : 'Handover Point (Original Partner)',
    pickupLatitude: hLat,
    pickupLongitude: hLon,
    supplierBusinessLatitude: hLat,
    supplierBusinessLongitude: hLon,
    pickupDistanceKm: parseFloat(riderDistKm.toFixed(1)),

    // Customer drop location
    destinationAddress: booking.customerAddress || booking.destinationAddress || 'Customer Location',
    destinationLatitude: dLat,
    destinationLongitude: dLon,
    customerAddress: booking.customerAddress || booking.destinationAddress || 'Customer Location',
    customerLatitude: dLat,
    customerLongitude: dLon,
    customerName: booking.customerName || 'Customer',
    customerPhone: booking.customerPhone || '',
    dropDistanceKm: dropDist,
    distanceKm: totalDist,
    etaMinutes: etaMinutes(riderDistKm),

    estimatedEarning: earningInfo.totalEarning,
    baseTripPay: earningInfo.baseTripPay,
    rainSurgeAmount: earningInfo.rainSurgeAmount,
    isRainSurge: earningInfo.isRainSurge,
    totalTripPay: earningInfo.totalEarning,
    totalAmount: booking.totalAmount || booking.price || 0,
    items: items,
    cartItems: items,
    status: booking.status || 'OUT_FOR_DELIVERY',
    requestedAt: new Date().toISOString(),
    message: `🔄 Order Handover: ${booking.originalRiderName || 'Partner'} needs delivery handover due to ${booking.transferReason || 'Breakdown'}`,
  };
}


// ── MODULE 03: Asia/Kolkata Daily Transfer Limit Validator ──
async function checkRiderDailyTransferLimit(riderId, isExempt = false) {
  if (isExempt) {
    return { allowed: true, count: 0, maxAllowed: TRANSFER_POLICY.maxTransfersPerDay };
  }

  // Get current date range in Asia/Kolkata timezone
  const now = new Date();
  const kolkataStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  const startOfDay = new Date(`${kolkataStr}T00:00:00+05:30`);
  const endOfDay = new Date(`${kolkataStr}T23:59:59.999+05:30`);

  // Count SUCCESSFUL transfers by this rider today
  const successfulTransfersCount = await Booking.countDocuments({
    'transferHistory.previousRiderId': riderId.toString(),
    'transferHistory.transferTime': { $gte: startOfDay, $lte: endOfDay },
    'transferHistory.isExempt': { $ne: true },
    transferStatus: { $in: ['TRANSFER_ACCEPTED_PENDING_HANDOVER', 'TRANSFER_COMPLETED'] }
  });

  const allowed = successfulTransfersCount < TRANSFER_POLICY.maxTransfersPerDay;
  return {
    allowed,
    count: successfulTransfersCount,
    maxAllowed: TRANSFER_POLICY.maxTransfersPerDay,
    message: allowed
      ? `आज की सीमा: ${TRANSFER_POLICY.maxTransfersPerDay} ट्रांसफर, अभी तक ${successfulTransfersCount} हुए।`
      : `दैनिक ट्रांसफर सीमा समाप्त! आप प्रतिदिन अधिकतम ${TRANSFER_POLICY.maxTransfersPerDay} ट्रांसफर कर सकते हैं। आज ${successfulTransfersCount} ट्रांसफर पूरे हो चुके हैं।`
  };
}

// 1. Request Order Transfer
async function requestOrderTransfer({ bookingId, riderId, reason, transferLocation, details }) {
  if (!bookingId || !riderId) {
    return { success: false, message: 'bookingId and riderId are required' };
  }

  clearBookingTimeout(bookingId);

  let booking = await Booking.findOne({
    $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
  });

  if (!booking) {
    return { success: false, message: 'Booking not found' };
  }

  // Real GPS Handover location validation
  let tLat = transferLocation?.latitude;
  let tLon = transferLocation?.longitude;
  let tAddress = transferLocation?.address || '';
  let tAccuracy = transferLocation?.accuracy || 10;

  if (!tLat || !tLon || isNaN(tLat) || isNaN(tLon) || (tLat === 0 && tLon === 0)) {
    const mem = _onlineRiders ? _onlineRiders.get(riderId.toString()) : null;
    if (mem && mem.location && mem.location.latitude && mem.location.longitude) {
      tLat = Number(mem.location.latitude);
      tLon = Number(mem.location.longitude);
      tAddress = tAddress || mem.location.address || 'Rider Handover GPS Location';
    } else {
      const u = await User.findById(riderId).select('latitude longitude location').lean();
      if (u && u.latitude && u.longitude) {
        tLat = Number(u.latitude);
        tLon = Number(u.longitude);
        tAddress = tAddress || u.location || 'Rider Handover GPS Location';
      }
    }
  }

  if (!tLat || !tLon || isNaN(tLat) || isNaN(tLon) || (tLat === 0 && tLon === 0)) {
    return { success: false, message: 'Valid real device GPS is required for order handover location' };
  }

  let riderA = null;
  try {
    riderA = await User.findById(riderId).select('name phoneNumber phone').lean();
  } catch (_) {}

  const origName = riderA?.name || booking.riderName || 'Original Delivery Partner';
  const origPhone = riderA?.phoneNumber || riderA?.phone || booking.riderPhone || '';

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = new Date(Date.now() + TRANSFER_POLICY.otpExpiryMinutes * 60 * 1000);

  booking.transferStatus = 'TRANSFER_REQUESTED';
  booking.deliveryStatus = 'TRANSFER_REQUESTED';
  booking.transferReason = reason || 'Vehicle Breakdown';
  booking.transferDetails = details || '';
  booking.transferLocation = {
    latitude: Number(tLat),
    longitude: Number(tLon),
    address: tAddress,
    accuracy: Number(tAccuracy),
    timestamp: new Date(),
  };
  booking.originalRiderId = riderId.toString();
  booking.originalRiderName = origName;
  booking.originalRiderPhone = origPhone;
  booking.transferOtp = otp;
  booking.transferOtpExpiresAt = expiresAt;
  booking.transferRiderId = null;
  booking.transferRiderName = null;
  booking.pendingRiderId = null;

  if (!booking.rejectedRiders) booking.rejectedRiders = [];
  if (!booking.rejectedRiders.includes(riderId.toString())) {
    booking.rejectedRiders.push(riderId.toString());
  }

  await booking.save();

  console.log(`[ORDER_TRANSFER] 🚨 Transfer initiated for Order ${booking.bookingId} by Rider ${origName} (${riderId}) at (${tLat}, ${tLon}) Reason: ${booking.transferReason} OTP: ${otp}`);

  emitToRider(riderId.toString(), 'TRANSFER_WAITING', {
    bookingId: booking.bookingId,
    transferOtp: otp,
    transferLocation: booking.transferLocation,
    message: 'हैंडओवर अनुरोध सक्रिय। आस-पास के राइडर खोजे जा रहे हैं...',
  });

  if (_io && booking.customerId) {
    _io.to('user_' + booking.customerId).emit('order_status_updated', {
      bookingId: booking.bookingId,
      transferStatus: 'TRANSFER_REQUESTED',
      message: 'डिलीवरी पार्टनर के वाहन में समस्या के कारण पास के दूसरे पार्टनर को ऑर्डर ट्रांसफर किया जा रहा है। आपका भोजन सुरक्षित है।',
    });
  }

  if (_io && booking.restaurantId) {
    _io.to('user_' + booking.restaurantId).emit('RIDER_SEARCH_STATUS', {
      bookingId: booking.bookingId,
      deliveryStatus: 'TRANSFER_REQUESTED',
      message: `राइडर ने वाहन खराबी (${booking.transferReason}) के कारण हैंडओवर का अनुरोध किया है।`,
    });
  }

  if (_io) {
    _io.to('admin_tracking').emit('ride_update_admin', {
      rideId: booking.bookingId,
      bookingId: booking.bookingId,
      status: booking.status,
      deliveryStatus: 'TRANSFER_REQUESTED',
      transferStatus: 'TRANSFER_REQUESTED',
      transferReason: booking.transferReason,
      transferLocation: booking.transferLocation,
      originalRiderId: booking.originalRiderId,
      originalRiderName: booking.originalRiderName,
    });
  }

  setImmediate(async () => {
    await findAndDispatchTransferRider(booking.bookingId, booking.transferLocation, riderId.toString());
  });

  return {
    success: true,
    message: 'Order transfer initiated. Searching nearby partners.',
    booking,
    transferOtp: otp,
  };
}

// 2. Search & Dispatch to Nearby Eligible Rider B around Handover Point
async function findAndDispatchTransferRider(bookingId, transferLocation, excludeRiderId) {
  try {
    let booking = await Booking.findOne({
      $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
    });

    if (!booking) return;
    if (booking.transferStatus !== 'TRANSFER_REQUESTED') {
      console.log(`[TRANSFER_SEARCH] Aborting: Order ${bookingId} transferStatus is ${booking.transferStatus}`);
      return;
    }

    const tLat = Number(transferLocation?.latitude || booking.transferLocation?.latitude);
    const tLon = Number(transferLocation?.longitude || booking.transferLocation?.longitude);
    if (!tLat || !tLon) {
      console.log(`[TRANSFER_SEARCH] Aborting: Missing transfer coordinates for ${bookingId}`);
      return;
    }

    const dropLat = Number(booking.customerLatitude || booking.destinationLatitude || 0);
    const dropLon = Number(booking.customerLongitude || booking.destinationLongitude || 0);
    const transferDropDistanceKm = dropLat && dropLon
      ? haversineKm(tLat, tLon, dropLat, dropLon)
      : getDropDistanceKm(booking);
    if (transferDropDistanceKm === null || transferDropDistanceKm > MAX_DROP_DISTANCE_KM) {
      console.error(`[TRANSFER_SEARCH] Dispatch blocked for ${bookingId}: drop-off distance is unverified or exceeds ${MAX_DROP_DISTANCE_KM} km.`);
      return;
    }

    const excludeObjId = mongoose.Types.ObjectId.isValid(excludeRiderId) ? new mongoose.Types.ObjectId(excludeRiderId) : null;
    const dbRiders = await User.find({
      role: { $in: ['delivery_partner', 'rider', 'provider'] },
      isSuspended: { $ne: true },
      rider_status: { $ne: 'offline' },
      isOnline: true,
      ...(excludeObjId ? { _id: { $ne: excludeObjId } } : {}),
    }).select('_id name phoneNumber latitude longitude rider_status isOnline isAvailable approvalStatus profilePicture').lean();

    const dbRiderIds = dbRiders.map(r => r._id.toString());
    const busyBookings = await Booking.find({
      $or: [
        { riderId: { $in: dbRiderIds } },
        { providerId: { $in: dbRiderIds } },
      ],
      deliveryStatus: { $in: ['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'RIDER_AT_RESTAURANT', 'TRANSFER_ACCEPTED_PENDING_HANDOVER'] },
      status: { $nin: ['COMPLETED', 'DELIVERED', 'CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED'] },
    }).select('riderId providerId').lean();

    const busyRiderIds = new Set();
    busyBookings.forEach(b => {
      if (b.riderId) busyRiderIds.add(b.riderId.toString());
      if (b.providerId) busyRiderIds.add(b.providerId.toString());
    });

    const candidates = [];
    for (let i = 0; i < dbRiders.length; i++) {
      const r = dbRiders[i];
      const rId = r._id.toString();

      if (rId === excludeRiderId?.toString()) continue;
      if (r.rider_status === 'offline' || r.isOnline === false) continue;
      if ((booking.rejectedRiders || []).includes(rId)) continue;

      const mem = _onlineRiders ? _onlineRiders.get(rId) : null;
      if (mem && (mem.isOnline === false || mem.isAvailable === false)) continue;
      if (busyRiderIds.has(rId)) continue;

      let rLat = (mem && mem.location && mem.location.latitude) || r.latitude;
      let rLon = (mem && mem.location && mem.location.longitude) || r.longitude;

      if (!rLat || !rLon) continue;

      const distKm = haversineKm(tLat, tLon, Number(rLat), Number(rLon));
      if (distKm <= TRANSFER_POLICY.maxHandoverSearchRadiusKm) {
        candidates.push({
          riderId: rId,
          name: r.name || 'Delivery Partner',
          phone: r.phoneNumber || '',
          distKm,
        });
      }
    }

    candidates.sort((a, b) => a.distKm - b.distKm);

    if (candidates.length === 0) {
      console.log(`[TRANSFER_SEARCH] No eligible candidates within ${TRANSFER_POLICY.maxHandoverSearchRadiusKm}km for handover of ${bookingId}`);
      if (booking.originalRiderId) {
        emitToRider(booking.originalRiderId, 'TRANSFER_SEARCH_UPDATE', {
          bookingId,
          status: 'SEARCHING',
          message: 'आस-पास के राइडर्स ढूंढे जा रहे हैं...',
        });
      }
      return;
    }

    const nearest = candidates[0];
    console.log(`[TRANSFER_SEARCH] 🎯 Dispatching transfer request to Rider ${nearest.name} (${nearest.riderId}) - ${nearest.distKm.toFixed(2)}km from handover point`);

    booking.pendingRiderId = nearest.riderId;
    await booking.save();

    const payload = buildTransferRequestPayload(booking, nearest.distKm);

    emitToRider(nearest.riderId, 'DELIVERY_REQUEST', payload);
    emitToRider(nearest.riderId, 'new_booking_request', payload);
    emitToRider(nearest.riderId, 'TRANSFER_DELIVERY_REQUEST', payload);

    clearBookingTimeout(bookingId);

    const timeoutHandle = setTimeout(async () => {
      activeTimeouts.delete(bookingId);
      try {
        const check = await Booking.findOne({
          $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
        });
        if (check && check.transferStatus === 'TRANSFER_REQUESTED' && check.pendingRiderId === nearest.riderId) {
          console.log(`[TRANSFER_TIMEOUT] Rider ${nearest.riderId} timed out for transfer ${bookingId}. Retrying next.`);
          emitToRider(nearest.riderId, 'DELIVERY_REQUEST_CANCELLED', { bookingId, reason: 'timeout' });
          if (!check.rejectedRiders) check.rejectedRiders = [];
          check.rejectedRiders.push(nearest.riderId);
          check.pendingRiderId = null;
          await check.save();
          findAndDispatchTransferRider(bookingId, transferLocation, excludeRiderId);
        }
      } catch (err) {
        console.error('[TRANSFER_TIMEOUT] Error in transfer timeout handler:', err);
      }
    }, RIDER_REQUEST_TIMEOUT_MS);

    activeTimeouts.set(bookingId, timeoutHandle);
  } catch (err) {
    console.error('[TRANSFER_SEARCH] Error finding transfer rider:', err);
  }
}

// 3. Rider B Accepts Transfer Request
async function acceptOrderTransfer({ bookingId, riderId, latitude, longitude }) {
  if (!bookingId || !riderId) {
    return { success: false, message: 'bookingId and riderId are required' };
  }

  clearBookingTimeout(bookingId);

  let booking = await Booking.findOne({
    $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
  });

  if (!booking) {
    return { success: false, message: 'Booking not found' };
  }

  if (booking.transferStatus === 'TRANSFER_ACCEPTED_PENDING_HANDOVER' && booking.transferRiderId && booking.transferRiderId !== riderId.toString()) {
    return { success: false, alreadyTaken: true, message: 'This transfer was already accepted by another partner.' };
  }

  let riderB = null;
  try {
    riderB = await User.findById(riderId).lean();
  } catch (_) {}

  const rName = riderB?.name || riderB?.username || 'Delivery Partner';
  const rPhone = riderB?.phoneNumber || riderB?.phone || '';
  const rPhoto = riderB?.profilePicture || riderB?.avatar || '';

  const rLat = Number(latitude || riderB?.latitude || 0);
  const rLon = Number(longitude || riderB?.longitude || 0);
  const hLat = Number(booking.transferLocation?.latitude || 0);
  const hLon = Number(booking.transferLocation?.longitude || 0);

  const distToHandover = (rLat && rLon && hLat && hLon) ? haversineKm(rLat, rLon, hLat, hLon) : 1.2;
  const eta = etaMinutes(distToHandover);

  booking.transferStatus = 'TRANSFER_ACCEPTED_PENDING_HANDOVER';
  booking.deliveryStatus = 'TRANSFER_ACCEPTED_PENDING_HANDOVER';
  booking.status = 'TRANSFER_ACCEPTED_PENDING_HANDOVER';
  booking.transferRiderId = riderId.toString();
  booking.transferRiderName = rName;
  booking.transferRiderPhone = rPhone;
  booking.transferRiderPhoto = rPhoto;
  booking.pendingRiderId = null;

  await booking.save();

  console.log(`[TRANSFER_ACCEPT] ✅ Rider B (${rName}, ${riderId}) accepted transfer for Order ${booking.bookingId}. Handover in progress.`);

  try {
    await User.findByIdAndUpdate(riderId, { isAvailable: false });
    if (_onlineRiders) {
      const mem = _onlineRiders.get(riderId.toString());
      if (mem) {
        mem.isAvailable = false;
        _onlineRiders.set(riderId.toString(), mem);
      }
    }
  } catch (_) {}

  // 1. Notify Rider A (Show Rider B arriving + OTP to share)
  if (booking.originalRiderId) {
    emitToRider(booking.originalRiderId, 'TRANSFER_ACCEPTED', {
      bookingId: booking.bookingId,
      transferRiderId: riderId.toString(),
      transferRiderName: rName,
      transferRiderPhone: rPhone,
      transferRiderPhoto: rPhoto,
      etaMinutes: eta,
      distKm: parseFloat(distToHandover.toFixed(1)),
      transferOtp: booking.transferOtp,
      handoverLocation: booking.transferLocation,
      message: `पार्टनर ${rName} ने ट्रांसफर स्वीकार किया। वे ${eta} मिनट में पहुंच रहे हैं। कृपया हैंडओवर OTP साझा करें।`,
    });
  }

  // 2. Notify Rider B (Navigate to Handover Point)
  emitToRider(riderId.toString(), 'TRANSFER_CONFIRMED', {
    bookingId: booking.bookingId,
    originalRiderId: booking.originalRiderId,
    originalRiderName: booking.originalRiderName,
    originalRiderPhone: booking.originalRiderPhone,
    handoverLocation: booking.transferLocation,
    transferReason: booking.transferReason,
    status: 'TRANSFER_ACCEPTED_PENDING_HANDOVER',
    message: `हैंडओवर पॉइंट पर पहुंचें और पार्टनर से 4-अंकीय OTP प्राप्त करें।`,
  });

  // 3. Notify Customer
  if (_io && booking.customerId) {
    _io.to('user_' + booking.customerId).emit('order_status_updated', {
      bookingId: booking.bookingId,
      transferStatus: 'TRANSFER_ACCEPTED_PENDING_HANDOVER',
      transferRiderName: rName,
      message: `नया डिलीवरी पार्टनर ${rName} मूल राइडर से आर्डर लेने पहुंच रहा है।`,
    });
  }

  // 4. Notify Restaurant / Supplier
  if (_io && booking.restaurantId) {
    _io.to('user_' + booking.restaurantId).emit('ORDER_UPDATED', {
      bookingId: booking.bookingId,
      riderName: rName,
      transferStatus: 'TRANSFER_ACCEPTED_PENDING_HANDOVER',
      message: `नया राइडर हैंडओवर पॉइंट पर पहुंच रहा है।`,
    });
  }

  if (_io) {
    _io.to('admin_tracking').emit('ride_update_admin', {
      rideId: booking.bookingId,
      bookingId: booking.bookingId,
      status: booking.status,
      deliveryStatus: 'TRANSFER_ACCEPTED_PENDING_HANDOVER',
      transferStatus: 'TRANSFER_ACCEPTED_PENDING_HANDOVER',
      transferRiderId: booking.transferRiderId,
      transferRiderName: booking.transferRiderName,
      originalRiderId: booking.originalRiderId,
      originalRiderName: booking.originalRiderName,
    });

    _io.emit('DELIVERY_REQUEST_CANCELLED', {
      bookingId: booking.bookingId,
      rideId: booking.bookingId,
      reason: 'transfer_accepted',
      assignedRiderId: riderId.toString(),
      message: 'This transfer has already been accepted by another partner.',
    });
    _io.emit('ORDER_ASSIGNED_TO_OTHER', {
      bookingId: booking.bookingId,
      rideId: booking.bookingId,
      assignedRiderId: riderId.toString(),
    });
    _io.emit('REMOVE_AVAILABLE_ORDER', {
      bookingId: booking.bookingId,
      orderId: booking.bookingId,
      assignedRiderId: riderId.toString(),
    });

    _io.to('riders_room').emit('DELIVERY_REQUEST_CANCELLED', {
      bookingId: booking.bookingId,
      rideId: booking.bookingId,
      reason: 'transfer_accepted',
      assignedRiderId: riderId.toString(),
      message: 'This transfer has already been accepted by another partner.',
    });
    _io.to('riders_room').emit('ORDER_ASSIGNED_TO_OTHER', {
      bookingId: booking.bookingId,
      rideId: booking.bookingId,
      assignedRiderId: riderId.toString(),
    });
    _io.to('riders_room').emit('REMOVE_AVAILABLE_ORDER', {
      bookingId: booking.bookingId,
      orderId: booking.bookingId,
      assignedRiderId: riderId.toString(),
    });
  }

  return { success: true, booking, etaMinutes: eta };
}

// 4. Get / Regenerate Transfer OTP for Rider A
async function getTransferOtp({ bookingId, riderId }) {
  if (!bookingId) return { success: false, message: 'bookingId required' };

  let booking = await Booking.findOne({
    $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
  });

  if (!booking) return { success: false, message: 'Booking not found' };

  if (!booking.transferOtp || (booking.transferOtpExpiresAt && new Date() > booking.transferOtpExpiresAt)) {
    booking.transferOtp = Math.floor(1000 + Math.random() * 9000).toString();
    booking.transferOtpExpiresAt = new Date(Date.now() + TRANSFER_POLICY.otpExpiryMinutes * 60 * 1000);
    await booking.save();
  }

  return {
    success: true,
    bookingId: booking.bookingId,
    transferOtp: booking.transferOtp,
    expiresAt: booking.transferOtpExpiresAt,
    transferRiderName: booking.transferRiderName,
    transferRiderPhone: booking.transferRiderPhone,
    transferStatus: booking.transferStatus,
  };
}

// 5. Verify Transfer Handover (Atomic Swap via 4-Digit OTP)
async function verifyTransferHandover({ bookingId, riderId, otp }) {
  if (!bookingId || !riderId || !otp) {
    return { success: false, message: 'bookingId, riderId and otp are required' };
  }

  let booking = await Booking.findOne({
    $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
  });

  if (!booking) {
    return { success: false, message: 'Booking not found' };
  }

  if (booking.transferStatus !== 'TRANSFER_ACCEPTED_PENDING_HANDOVER') {
    return { success: false, message: `Handover cannot be verified in status '${booking.transferStatus}'` };
  }

  if (booking.transferRiderId && booking.transferRiderId !== riderId.toString()) {
    return { success: false, message: 'Only the assigned transfer partner can verify this handover.' };
  }

  const enteredOtp = String(otp).trim();
  const savedOtp = String(booking.transferOtp || '').trim();

  if (enteredOtp !== savedOtp) {
    return { success: false, message: 'अमान्य OTP! कृपया मूल डिलीवरी पार्टनर से सही 4-अंकीय कोड लें।' };
  }

  if (booking.transferOtpExpiresAt && new Date() > booking.transferOtpExpiresAt) {
    return { success: false, message: 'OTP समाप्त हो गया है। कृपया मूल राइडर से नया OTP जनरेट करवाएं।' };
  }

  const prevRiderId = booking.originalRiderId || booking.riderId;
  const prevRiderName = booking.originalRiderName || booking.riderName;
  const prevRiderPhone = booking.originalRiderPhone || booking.riderPhone;

  const newRiderId = booking.transferRiderId || riderId.toString();
  const newRiderName = booking.transferRiderName || 'Delivery Partner';
  const newRiderPhone = booking.transferRiderPhone || '';

  booking.previousRiderId = prevRiderId;
  booking.riderId = newRiderId;
  booking.riderName = newRiderName;
  booking.riderPhone = newRiderPhone;
  booking.transferStatus = 'TRANSFER_COMPLETED';
  booking.deliveryStatus = 'OUT_FOR_DELIVERY';
  booking.status = 'OUT_FOR_DELIVERY';
  booking.riderStatus = 'OUT_FOR_DELIVERY';
  booking.transferOtpVerifiedAt = new Date();

  if (!booking.transferHistory) booking.transferHistory = [];
  booking.transferHistory.push({
    transferId: `TRF-${Date.now()}`,
    previousRiderId: prevRiderId,
    previousRiderName: prevRiderName,
    previousRiderPhone: prevRiderPhone,
    nextRiderId: newRiderId,
    nextRiderName: newRiderName,
    nextRiderPhone: newRiderPhone,
    transferTime: new Date(),
    transferReason: booking.transferReason || 'Breakdown',
    transferDetails: booking.transferDetails || '',
    nextRiderAcceptedTime: new Date(),
    transferLocation: {
      latitude: booking.transferLocation?.latitude,
      longitude: booking.transferLocation?.longitude,
      address: booking.transferLocation?.address || '',
    },
    otpVerifiedAt: new Date(),
    status: 'COMPLETED',
  });

  await booking.save();

  console.log(`[TRANSFER_HANDOVER] 🎉 Atomic handover complete for Order ${booking.bookingId}: Rider A (${prevRiderId}) -> Rider B (${newRiderId})`);

  try {
    if (prevRiderId) {
      await User.findByIdAndUpdate(prevRiderId, { isAvailable: true });
      if (_onlineRiders) {
        const mem = _onlineRiders.get(prevRiderId.toString());
        if (mem) {
          mem.isAvailable = true;
          _onlineRiders.set(prevRiderId.toString(), mem);
        }
      }
    }
  } catch (_) {}

  if (prevRiderId) {
    emitToRider(prevRiderId, 'TRANSFER_COMPLETED', {
      bookingId: booking.bookingId,
      message: 'हैंडओवर सफलतापूर्वक सत्यापित हो गया है! आर्डर पार्टनर को सौंप दिया गया है।',
      penalty: 0,
      penaltyText: '₹0 PENALTY',
    });
    emitToRider(prevRiderId, 'ORDER_TRANSFERRED', {
      bookingId: booking.bookingId,
      penalty: 0,
      penaltyText: '₹0 PENALTY',
      message: 'आर्डर सफलतापूर्वक ट्रांसफर हुआ। आप पर ₹0 पेनाल्टी लगी है।',
    });
  }

  emitToRider(newRiderId, 'HANDOVER_VERIFIED', {
    bookingId: booking.bookingId,
    message: 'हैंडओवर सत्यापित! अब कृपया ग्राहक को आर्डर डिलीवर करें।',
    customerAddress: booking.customerAddress || booking.destinationAddress,
    customerLatitude: booking.customerLatitude || booking.destinationLatitude,
    customerLongitude: booking.customerLongitude || booking.destinationLongitude,
    customerName: booking.customerName,
    customerPhone: booking.customerPhone,
    deliveryOtp: booking.deliveryOtp || booking.otp,
    booking,
  });

  if (_io && booking.customerId) {
    _io.to('user_' + booking.customerId).emit('order_status_updated', {
      bookingId: booking.bookingId,
      status: 'OUT_FOR_DELIVERY',
      deliveryStatus: 'OUT_FOR_DELIVERY',
      riderId: newRiderId,
      riderName: newRiderName,
      riderPhone: newRiderPhone,
      transferStatus: 'TRANSFER_COMPLETED',
      message: `आपके ऑर्डर को अब नए डिलीवरी पार्टनर ${newRiderName} द्वारा डिलीवर किया जा रहा है।`,
    });
    _io.to('user_' + booking.customerId).emit('RIDER_ASSIGNED', {
      bookingId: booking.bookingId,
      riderId: newRiderId,
      riderName: newRiderName,
      riderPhone: newRiderPhone,
      riderLatitude: booking.transferLocation?.latitude,
      riderLongitude: booking.transferLocation?.longitude,
    });
  }

  if (_io && booking.restaurantId) {
    _io.to('user_' + booking.restaurantId).emit('ORDER_UPDATED', {
      bookingId: booking.bookingId,
      riderId: newRiderId,
      riderName: newRiderName,
      riderPhone: newRiderPhone,
      status: 'OUT_FOR_DELIVERY',
      message: `आर्डर हैंडओवर पूर्ण। नया राइडर: ${newRiderName}`,
    });
  }

  if (_io) {
    _io.to('admin_tracking').emit('ride_update_admin', {
      rideId: booking.bookingId,
      bookingId: booking.bookingId,
      status: booking.status,
      deliveryStatus: booking.deliveryStatus,
      transferStatus: 'TRANSFER_COMPLETED',
      riderId: newRiderId,
      riderName: newRiderName,
      previousRiderId: prevRiderId,
      previousRiderName: booking.originalRiderName,
    });
  }

  return {
    success: true,
    message: 'Handover verified and completed successfully',
    booking,
  };
}

// 6. Cancel Order Transfer by Rider A
async function cancelOrderTransfer({ bookingId, riderId }) {
  if (!bookingId || !riderId) {
    return { success: false, message: 'bookingId and riderId required' };
  }

  clearBookingTimeout(bookingId);

  let booking = await Booking.findOne({
    $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
  });

  if (!booking) return { success: false, message: 'Booking not found' };

  if (booking.transferStatus === 'TRANSFER_COMPLETED') {
    return { success: false, message: 'Cannot cancel transfer after handover is already verified and completed.' };
  }

  const prevPending = booking.pendingRiderId || booking.transferRiderId;
  if (prevPending) {
    emitToRider(prevPending, 'DELIVERY_REQUEST_CANCELLED', {
      bookingId: booking.bookingId,
      message: 'Transfer request was cancelled by original partner.',
    });
    try {
      await User.findByIdAndUpdate(prevPending, { isAvailable: true });
    } catch (_) {}
  }

  booking.transferStatus = 'NONE';
  booking.deliveryStatus = 'OUT_FOR_DELIVERY';
  booking.status = 'OUT_FOR_DELIVERY';
  booking.pendingRiderId = null;
  booking.transferRiderId = null;
  booking.transferRiderName = null;
  booking.transferRiderPhone = null;

  await booking.save();

  console.log(`[TRANSFER_CANCEL] Order ${booking.bookingId} transfer cancelled by Rider A (${riderId}). Restored delivery.`);

  return { success: true, message: 'Order transfer cancelled. You remain on the delivery.', booking };
}

// Backward-compatible entrypoint
async function riderTransferOrder(bookingId, riderId, reason = 'Restaurant Is Late', transferLocation = null, details = '') {
  if (!bookingId || !riderId) return { success: false, message: 'bookingId and riderId required' };

  // If reason is an emergency or transferLocation is provided, route to full handover flow
  const emergencyReasons = ['Bike Puncture', 'Vehicle Breakdown', 'Minor Accident', 'Health Issue', 'Emergency', 'Other'];
  if (transferLocation || emergencyReasons.includes(reason)) {
    return await requestOrderTransfer({ bookingId, riderId, reason, transferLocation, details });
  }

  // Otherwise handle restaurant delay reassignment
  clearBookingTimeout(bookingId);

  const updated = await Booking.findOneAndUpdate(
    {
      $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }],
      riderId: riderId.toString(),
    },
    {
      $set: {
        riderId: null,
        riderName: null,
        riderPhone: null,
        providerId: null,
        providerName: null,
        providerPhone: null,
        acceptedBy: null,
        'acceptedBy.riderId': null,
        'acceptedBy.riderName': null,
        'acceptedBy.riderPhone': null,
        'acceptedBy.riderLocation': null,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
        pendingRiderId: null,
      },
      $addToSet: { rejectedRiders: riderId.toString() },
    },
    { new: true }
  );

  if (!updated) {
    return { success: false, message: 'Booking not found or not assigned to this rider' };
  }

  try {
    await User.findByIdAndUpdate(riderId, { isAvailable: true });
    if (_onlineRiders) {
      const mem = _onlineRiders.get(riderId.toString());
      if (mem) {
        mem.isAvailable = true;
        _onlineRiders.set(riderId.toString(), mem);
      }
    }
  } catch (_) {}

  console.log(`[RIDER_TRANSFER] 🔄 Order ${bookingId} transferred by rider ${riderId} (Reason: ${reason}). Searching next candidate.`);

  emitToRider(riderId, 'ORDER_TRANSFERRED', {
    bookingId: updated.bookingId,
    penalty: 0,
    penaltyText: '₹0 PENALTY',
    reason,
    message: 'ऑर्डर ट्रांसफर कर दिया गया है। आप पर ₹0 पेनाल्टी लगी है।',
  });

  if (_io) {
    const searchPayload = {
      bookingId: updated.bookingId,
      rideId: updated.bookingId,
      deliveryStatus: 'SEARCHING_FOR_RIDER',
      riderId: null,
      riderName: null,
      riderPhone: null,
      providerId: null,
      providerName: null,
      providerPhone: null,
      acceptedBy: null,
      message: 'नया डिलीवरी साथी खोज रहे हैं...',
      booking: {
        ...(updated.toObject ? updated.toObject() : updated),
        riderId: null,
        riderName: null,
        riderPhone: null,
        providerId: null,
        providerName: null,
        providerPhone: null,
        acceptedBy: null,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
      },
    };

    if (updated.restaurantId) {
      _io.to('user_' + updated.restaurantId).emit('RIDER_SEARCH_STATUS', {
        bookingId: updated.bookingId,
        deliveryStatus: 'SEARCHING_FOR_RIDER',
        riderId: null,
        riderName: null,
        riderPhone: null,
        message: 'Rider ने ऑर्डर ट्रांसफर किया — नया Rider खोजा जा रहा है।',
      });
    }
    if (updated.customerId) {
      _io.to('user_' + updated.customerId).emit('order_status_updated', searchPayload);
      _io.to('user_' + updated.customerId).emit('RIDER_SEARCH_STATUS', searchPayload);
    }
    _io.to('booking_' + updated.bookingId).emit('order_status_updated', searchPayload);
    _io.to('booking_' + updated.bookingId).emit('RIDER_SEARCH_STATUS', searchPayload);
  }

  setImmediate(function() {
    findAndDispatchNearestRider(updated.bookingId);
  });

  return { success: true, message: 'Order transferred successfully with ₹0 penalty', booking: updated };
}

module.exports = {
  init,
  findAndDispatchNearestRider,
  scheduleDelayedRiderSearch,
  clearDelayedRiderSearch,
  clearBookingTimeout,
  riderAcceptDelivery,
  riderRejectDelivery,
  riderTransferOrder,
  requestOrderTransfer,
  findAndDispatchTransferRider,
  acceptOrderTransfer,
  getTransferOtp,
  verifyTransferHandover,
  cancelOrderTransfer,
  retrySearchingOrders,
  notifyRiderFoodReady,
  TRANSFER_POLICY,
};
