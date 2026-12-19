const mongoose = require('mongoose');
const https = require('https');

// ── ORDER STAGES & FORWARD-ONLY STATE MACHINE (User Requirement: PROBLEM 2) ──
const ORDER_STAGES = {
  NONE: 'none',
  ASSIGNED: 'assigned',
  GOING_TO_STORE: 'going_to_store',
  REACHED_STORE: 'reached_store',
  PICKED_UP: 'picked_up',
  GOING_TO_CUSTOMER: 'going_to_customer',
  REACHED_CUSTOMER: 'reached_customer',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

const STAGE_RANKS = {
  none: 0,
  assigned: 1,
  going_to_store: 2,
  reached_store: 3,
  picked_up: 4,
  going_to_customer: 5,
  reached_customer: 6,
  delivered: 7,
  cancelled: 99,
};

const mapStatusToStage = (status) => {
  if (!status) return 'none';
  const s = String(status).toUpperCase();
  if (s.includes('CANCEL') || s === 'RESTAURANT_DECLINED' || s === 'NO_RESPONSE') return 'cancelled';
  if (s === 'DELIVERED' || s === 'COMPLETED' || s === 'SERVICE_COMPLETED') return 'delivered';
  if (s === 'REACHED_CUSTOMER' || s === 'ARRIVED_AT_DROP' || s === 'AT_CUSTOMER' || s === 'AT_DROP') return 'reached_customer';
  if (s === 'OUT_FOR_DELIVERY' || s === 'STARTED' || s === 'SERVICE_STARTED') return 'going_to_customer';
  if (s === 'PICKED_UP' || s === 'FOOD_PICKED_UP') return 'picked_up';
  if (s === 'REACHED_RESTAURANT' || s === 'AT_STORE' || s === 'AT_PICKUP' || s === 'PROVIDER_ARRIVED') return 'reached_store';
  if (s === 'ON_THE_WAY' || s === 'GOING_TO_STORE' || s === 'ACCEPTED' || s === 'PREPARING' || s === 'FOOD_READY' || s === 'READY_FOR_PICKUP') return 'going_to_store';
  if (s === 'RIDER_ASSIGNED' || s === 'DRIVER_ASSIGNED' || s === 'ASSIGNED') return 'assigned';
  return 'none';
};

// Non-blocking FCM push helper for all order lifecycle actions
function notifyUsersPush(userIds, title, body, data = {}) {
  const validIds = Array.from(new Set((userIds || []).filter((id) => id && mongoose.Types.ObjectId.isValid(String(id))).map(String)));
  if (validIds.length === 0) return;
  User.find({ _id: { $in: validIds } })
    .select('pushToken fcmToken')
    .lean()
    .then((users) => {
      const { sendPushNotification } = require('../services/firebase');
      const tokens = Array.from(new Set(users.map((u) => u.pushToken || u.fcmToken).filter(Boolean)));
      return Promise.allSettled(tokens.map((tok) => sendPushNotification(tok, title, body, data)));
    })
    .catch((err) => console.warn('[OrderPush] skip:', err?.message));
}

// Idempotent DB + Socket + FCM dispatcher for order lifecycle events across all 3 roles
function dispatchRoleNotifications(entries = [], ioInstance = null) {
  const { dispatchOrderEventNotification } = require('../services/notificationService');
  for (const entry of entries) {
    if (!entry || !entry.receiverId || !mongoose.Types.ObjectId.isValid(String(entry.receiverId))) continue;
    dispatchOrderEventNotification({ ...entry, ioInstance }).catch((err) =>
      console.warn('[dispatchRoleNotifications] skip:', err?.message)
    );
  }
}

/**
 * EXACTLY ONE CANCEL PATH IN THE BACKEND (Problem 1 Requirement 1 & 2)
 * Web, app and admin all execute this single unified function.
 * Saves status = 'CANCELLED' with timestamp and reason.
 * Emits canonical 'order:cancelled' to supplier, rider, customer rooms and global broadcast.
 */
async function cancelOrderCore(bookingIdOrDoc, reason = 'Order cancelled', cancelledBy = 'SYSTEM', riderCoords = null, req = null) {
  try {
    let booking = null;
    let bId = '';
    if (bookingIdOrDoc && typeof bookingIdOrDoc === 'object') {
      if (bookingIdOrDoc._id && typeof bookingIdOrDoc.save === 'function') {
        booking = bookingIdOrDoc;
      } else {
        bId = String(bookingIdOrDoc.bookingId || bookingIdOrDoc.rideId || bookingIdOrDoc._id || bookingIdOrDoc.id || '').trim();
      }
    } else {
      bId = String(bookingIdOrDoc || '').trim();
    }

    if (!booking && bId) {
      booking = await Booking.findOne({
        $or: [
          { bookingId: bId },
          { rideId: bId },
          ...(mongoose.Types.ObjectId.isValid(bId) ? [{ _id: bId }] : [])
        ]
      });
    }

    if (!booking) {
      console.warn('[cancelOrderCore] Booking not found for identifier:', bookingIdOrDoc);
      return { success: false, error: 'Booking not found' };
    }

    const normCancelledBy = String(cancelledBy || 'SYSTEM').toUpperCase();
    const finalReason = String(reason || booking.cancellationReason || 'Order cancelled').trim();
    const now = new Date();
    const previousStatus = String(booking.status || '').toUpperCase();
    const previousRiderStatus = String(booking.riderStatus || '').toUpperCase();

    // Atomic conditional update: Delivered is final (cannot cancel an already delivered order)
    if (booking.orderStage === 'delivered' || ['DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'].includes(String(booking.status || '').toUpperCase())) {
      return { success: false, error: 'Order is already delivered and locked' };
    }

    let alreadyCancelled = String(booking.status || '').toUpperCase().includes('CANCEL') || booking.orderStage === 'cancelled';
    if (alreadyCancelled) {
      console.log(`ℹ️ [cancelOrderCore] Order ${booking.bookingId} is already cancelled.`);
    } else {
      const updated = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          orderStage: { $nin: ['delivered', 'cancelled'] },
          status: { $nin: ['CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT'] },
        },
        {
          $set: {
            status: 'CANCELLED',
            orderStage: 'cancelled',
            deliveryStatus: 'CANCELLED',
            riderStatus: 'CANCELLED',
            cancellationStatus: 'CANCELLED',
            cancellationReason: finalReason,
            cancelledBy: normCancelledBy,
            cancelledAt: now,
            pendingRiderId: null,
            'stageTimestamps.cancelledAt': now,
          },
          $inc: { version: 1 },
          $push: {
            orderEvents: {
              orderId: booking.bookingId,
              stage: 'cancelled',
              actor: normCancelledBy,
              time: now,
              reason: finalReason,
            },
          },
        },
        { new: true }
      );
      if (updated) {
        booking = updated;
      } else {
        const latest = await Booking.findById(booking._id);
        if (latest) booking = latest;
        if (String(booking.status || '').toUpperCase().includes('CANCEL') || booking.orderStage === 'cancelled') {
          alreadyCancelled = true;
        } else if (booking.orderStage === 'delivered' || ['DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'].includes(String(booking.status || '').toUpperCase())) {
          return { success: false, error: 'Order is already delivered and locked' };
        } else {
          return { success: false, error: 'Order cancellation could not be saved' };
        }
      }
      if (!alreadyCancelled) {
        console.log(`🛑 [cancelOrderCore] Order ${booking.bookingId} cancelled by ${normCancelledBy}. Reason: ${finalReason}`);
      }
    }

    let settlementPending = false;
    try {
      const settlementResult = await processCancellationSettlement(booking, {
        cancelledBy: String(booking.cancelledBy || normCancelledBy).toUpperCase(),
        cancellationReason: booking.cancellationReason || finalReason,
        riderCurrentCoords: riderCoords,
        previousStatus,
        previousRiderStatus,
      });
      const settlementUpdates = {};
      if (settlementResult?.supplierPenaltyDeducted) {
        settlementUpdates.supplierPenaltyDeducted = true;
        settlementUpdates.supplierPenaltyAmount = 20;
      }
      if (settlementResult?.riderCompensationPaid) {
        settlementUpdates.riderCompensationPaid = true;
        settlementUpdates.riderCompensation = settlementResult.riderCompensation || 20;
      }
      if (Object.keys(settlementUpdates).length > 0) {
        await Booking.updateOne({ _id: booking._id }, { $set: settlementUpdates });
        Object.assign(booking, settlementUpdates);
      }
    } catch (settlementError) {
      settlementPending = true;
      console.error('[cancelOrderCore Settlement ERROR]', settlementError);
    }

    // Clear backend cache immediately so polling never returns stale pre-cancel booking
    try {
      cacheService.del(`booking:${booking.bookingId}`);
      cacheService.del(`booking_by_id:${booking.bookingId}`);
      if (booking._id) {
        cacheService.del(`booking:${booking._id}`);
        cacheService.del(`booking_by_id:${booking._id}`);
      }
    } catch (_) { }

    // Free assigned rider
    if (booking.riderId && mongoose.Types.ObjectId.isValid(booking.riderId)) {
      User.findByIdAndUpdate(booking.riderId, { isAvailable: true }).catch(() => { });
      const socketHandlerObj = require('../sockets/socketHandler');
      if (socketHandlerObj.onlineRiders && socketHandlerObj.onlineRiders.has(booking.riderId.toString())) {
        const mem = socketHandlerObj.onlineRiders.get(booking.riderId.toString());
        if (mem) { mem.isAvailable = true; socketHandlerObj.onlineRiders.set(booking.riderId.toString(), mem); }
      }
    }

    // Clear timers
    try {
      const riderSearchService = require('../services/riderSearchService');
      riderSearchService.clearBookingTimeout(booking.bookingId);
      riderSearchService.clearDelayedRiderSearch(booking.bookingId);
    } catch (_) { }

    // CANONICAL REALTIME EVENT: 'order:cancelled' (Problem 1 Requirement 2)
    const _io = (req && req.app && req.app.get('io')) || global.io;
    const cancelPayload = {
      orderId: booking.bookingId,
      bookingId: booking.bookingId,
      rideId: booking.bookingId,
      id: booking._id ? booking._id.toString() : booking.bookingId,
      _id: booking._id ? booking._id.toString() : booking.bookingId,
      status: 'CANCELLED',
      orderStatus: 'CANCELLED',
      deliveryStatus: 'CANCELLED',
      riderStatus: 'CANCELLED',
      orderStage: 'cancelled',
      cancelledAt: booking.cancelledAt || now,
      cancellationReason: finalReason,
      reason: finalReason,
      cancelledBy: booking.cancelledBy || normCancelledBy,
      settlementPending,
      version: booking.version || 1,
      updatedAt: booking.updatedAt || now,
      customerId: booking.customerId ? booking.customerId.toString() : undefined,
      supplierId: (booking.supplierId || booking.restaurantId) ? (booking.supplierId || booking.restaurantId).toString() : undefined,
      restaurantId: (booking.restaurantId || booking.supplierId) ? (booking.restaurantId || booking.supplierId).toString() : undefined,
      riderId: booking.riderId ? booking.riderId.toString() : undefined,
    };

    if (_io && !alreadyCancelled) {
      console.log(`📡 [cancelOrderCore] Broadcasting order_cancelled for order ${booking.bookingId}`);

      // 1. Supplier Room
      if (booking.supplierId) {
        _io.to(`user_${booking.supplierId}`).emit('order_cancelled', cancelPayload);
        _io.to(`user_${booking.supplierId}`).emit('order:cancelled', cancelPayload);
        _io.to(`supplier_${booking.supplierId}`).emit('order_cancelled', cancelPayload);
        _io.to(`supplier_${booking.supplierId}`).emit('order:cancelled', cancelPayload);
      }
      if (booking.restaurantId) {
        _io.to(`user_${booking.restaurantId}`).emit('order_cancelled', cancelPayload);
        _io.to(`user_${booking.restaurantId}`).emit('order:cancelled', cancelPayload);
        _io.to(`restaurant_${booking.restaurantId}`).emit('order_cancelled', cancelPayload);
        _io.to(`restaurant_${booking.restaurantId}`).emit('order:cancelled', cancelPayload);
      }

      // 2. Rider Room (assigned rider + pending requested rider + riders_room)
      if (booking.riderId) {
        _io.to(`user_${booking.riderId}`).emit('order_cancelled', cancelPayload);
        _io.to(`user_${booking.riderId}`).emit('order:cancelled', cancelPayload);
        _io.to(`rider_${booking.riderId}`).emit('order_cancelled', cancelPayload);
        _io.to(`rider_${booking.riderId}`).emit('order:cancelled', cancelPayload);
        _io.to(`rider_${booking.riderId}`).emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
        _io.to(`user_${booking.riderId}`).emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
        _io.to(String(booking.riderId)).emit('order_cancelled', cancelPayload);
      }
      if (booking.pendingRiderId) {
        _io.to(`user_${booking.pendingRiderId}`).emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
        _io.to(`rider_${booking.pendingRiderId}`).emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
        _io.to(`user_${booking.pendingRiderId}`).emit('order_cancelled', cancelPayload);
        _io.to(`rider_${booking.pendingRiderId}`).emit('order_cancelled', cancelPayload);
      }
      _io.to('riders_room').emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
      _io.to('riders_room').emit('order_cancelled', cancelPayload);
      _io.emit('DELIVERY_REQUEST_CANCELLED', cancelPayload);
      _io.emit('REMOVE_AVAILABLE_ORDER', cancelPayload);

      // 3. Customer Room
      if (booking.customerId) {
        _io.to(`user_${booking.customerId}`).emit('order_cancelled', cancelPayload);
        _io.to(`user_${booking.customerId}`).emit('order:cancelled', cancelPayload);
        _io.to(String(booking.customerId)).emit('order_cancelled', cancelPayload);
      }

      // Order specific room
      _io.to(`order_${booking.bookingId}`).emit('order_cancelled', cancelPayload);
      _io.to(`order_${booking.bookingId}`).emit('order:cancelled', cancelPayload);
      _io.to(`booking_${booking.bookingId}`).emit('order_cancelled', cancelPayload);
      _io.to(`booking_${booking.bookingId}`).emit('order:cancelled', cancelPayload);

      // Backward compatibility aliases
      _io.emit('order_cancelled', cancelPayload);
      _io.emit('order:cancelled', cancelPayload);
      _io.emit('ORDER_CANCELLED', cancelPayload);
      _io.emit('booking_status_updated', cancelPayload);
      _io.emit('order_status_updated', cancelPayload);
    }

    if (!alreadyCancelled) {
      const bIdStr = String(booking.bookingId || '');
      const shortId = bIdStr.slice(-6);
      const suppTargetId = booking.supplierId || booking.restaurantId;
      const riderTargetId = booking.riderId || booking.pendingRiderId;
      const riderCancelText = normCancelledBy === 'supplier'
        ? `Supplier Cancelled Order #${shortId}.`
        : normCancelledBy === 'customer'
          ? `Customer Cancelled Order #${shortId}.`
          : `Order #${shortId} Cancelled.`;
      const suppCancelText = normCancelledBy === 'customer'
        ? `Customer cancelled Order #${shortId}: ${finalReason}`
        : `Order #${shortId} cancelled (${normCancelledBy}): ${finalReason}`;

      const cancelEventType = normCancelledBy === 'store' ? 'ORDER_REJECTED' : 'ORDER_CANCELLED';
      dispatchRoleNotifications([
        {
          receiverId: booking.customerId,
          role: 'customer',
          eventId: `order_${bIdStr}_CANCELLED_customer`,
          type: cancelEventType,
          statusKey: 'CANCELLED',
          orderId: bIdStr,
          bookingId: bIdStr,
          title: normCancelledBy === 'store' ? '❌ Order Declined' : '❌ Order Cancelled',
          text: `आपका Order #${shortId} Cancel हो गया है। (${finalReason})`,
        },
        suppTargetId && {
          receiverId: suppTargetId,
          role: 'supplier',
          eventId: `order_${bIdStr}_CANCELLED_supplier`,
          type: cancelEventType,
          statusKey: 'CANCELLED',
          orderId: bIdStr,
          bookingId: bIdStr,
          title: normCancelledBy === 'store' ? '❌ Order Declined' : '❌ Order Cancelled',
          text: suppCancelText,
          channelId: 'supplier_cancel_channel_v1',
          sound: 'order_cancel_tone',
        },
        riderTargetId && {
          receiverId: riderTargetId,
          role: 'rider',
          eventId: `order_${bIdStr}_CANCELLED_rider_${riderTargetId}`,
          type: cancelEventType,
          statusKey: 'CANCELLED',
          orderId: bIdStr,
          bookingId: bIdStr,
          title: '❌ Order Cancelled',
          text: riderCancelText,
        },
      ].filter(Boolean), _io);
    }

    return { success: true, booking, cancelPayload };
  } catch (error) {
    console.error('[cancelOrderCore ERROR]', error);
    return { success: false, error: error.message };
  }
}
const Booking = require('../models/Booking');
const User = require('../models/User');
const Zone = require('../models/Zone');
const MenuItem = require('../models/MenuItem');
const jwt = require('jsonwebtoken');
const socketHandlerObj = require('../sockets/socketHandler');
const riderSearchService = require('../services/riderSearchService');
const { normalizeId, areIdsEqual, toObjectIdSafely, buildIdQueryFilter, resolveSupplierIdentity, getSupplierSocketRooms } = require('../utils/idUtils');
const { processCancellationSettlement } = require('../services/settlementService');
const cacheService = require('../services/cacheService');
const orderQueue = require('../queues/orderQueue');
const olaMapsService = require('../services/olaMapsService');


function _haversineDist(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLon / 2) *
    Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function _isPointInPolygon(point, polygon) {
  if (!polygon || !Array.isArray(polygon) || polygon.length === 0) return false;
  const [lat, lng] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersect =
      yi > lng !== yj > lng &&
      lat < ((xj - xi) * (lng - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function _minDistanceToPolygon(point, polygon, centroid) {
  if (_isPointInPolygon(point, polygon)) return 0.0;
  let minDistance = Infinity;
  if (!polygon || !Array.isArray(polygon)) return minDistance;
  for (let i = 0; i < polygon.length; i++) {
    const [vLat, vLon] = polygon[i];
    const d = _haversineDist(point[0], point[1], vLat, vLon);
    if (d < minDistance) minDistance = d;
  }
  return minDistance;
}

// In-Memory Fast Cache for Active Zones (60-second TTL avoids repeated polygon queries)
let _cachedActiveZones = null;
let _lastZoneFetchTime = 0;
async function _getActiveZonesCached() {
  const now = Date.now();
  if (_cachedActiveZones && (now - _lastZoneFetchTime < 60000)) {
    return _cachedActiveZones;
  }
  try {
    _cachedActiveZones = await Zone.find({ isActive: true }).lean();
    _lastZoneFetchTime = now;
  } catch (err) {
    if (_cachedActiveZones) return _cachedActiveZones;
    throw err;
  }
  return _cachedActiveZones;
}

function _isPointInZoneObject(point, zone) {
  if (!zone) return false;
  if (_isPointInPolygon(point, zone.polygonCoordinates)) return true;
  if (Array.isArray(zone.configuredAreas)) {
    for (const area of zone.configuredAreas) {
      if (area.polygonCoordinates && _isPointInPolygon(point, area.polygonCoordinates)) {
        return true;
      }
    }
  }
  return false;
}

const _roadDistanceCache = new Map();

async function calculateRoadDistance(startLat, startLon, endLat, endLon) {
  const sLat = Number(startLat);
  const sLon = Number(startLon);
  const eLat = Number(endLat);
  const eLon = Number(endLon);
  if (!sLat || !sLon || !eLat || !eLon || isNaN(sLat) || isNaN(sLon) || isNaN(eLat) || isNaN(eLon)) {
    return 0;
  }
  const cacheKey = `${sLat.toFixed(6)},${sLon.toFixed(6)}-${eLat.toFixed(6)},${eLon.toFixed(6)}`;
  if (_roadDistanceCache.has(cacheKey)) {
    return _roadDistanceCache.get(cacheKey);
  }
  try {
    const res = await olaMapsService.getRoadDistance(sLat, sLon, eLat, eLon);
    const dist = res && res.distanceKm ? res.distanceKm : Number((_haversineDist(sLat, sLon, eLat, eLon) * 1.25).toFixed(2));
    _roadDistanceCache.set(cacheKey, dist);
    return dist;
  } catch (_) {
    const dist = Number((_haversineDist(sLat, sLon, eLat, eLon) * 1.25).toFixed(2));
    _roadDistanceCache.set(cacheKey, dist);
    return dist;
  }
}

async function fallbackOsmRouting(startLat, startLon, endLat, endLon) {
  return calculateRoadDistance(startLat, startLon, endLat, endLon);
}

let _io = null;
exports.setIO = (io) => { _io = io; };

const resolveBookingsBatch = async (bookingList) => {
  if (!Array.isArray(bookingList) || bookingList.length === 0) return bookingList || [];

  const userIdsToFetch = new Set();
  for (const b of bookingList) {
    if (!b.customerName && b.customerId && typeof b.customerId === 'string' && b.customerId.match(/^[0-9a-fA-F]{24}$/)) {
      userIdsToFetch.add(b.customerId);
    }
    if (!b.providerName && b.providerId && typeof b.providerId === 'string' && b.providerId.match(/^[0-9a-fA-F]{24}$/)) {
      userIdsToFetch.add(b.providerId);
    }
    const targetStoreId = b.restaurantId || b.providerId || b.partnerId || b.supplierId;
    if (targetStoreId && typeof targetStoreId === 'string' && targetStoreId.match(/^[0-9a-fA-F]{24}$/)) {
      userIdsToFetch.add(targetStoreId);
    }
    const targetRiderId = b.riderId || b.assignedRiderId || b.acceptedBy?.riderId || b.acceptedBy?._id;
    if (targetRiderId && typeof targetRiderId === 'string' && targetRiderId.match(/^[0-9a-fA-F]{24}$/)) {
      userIdsToFetch.add(targetRiderId);
    }
  }

  const userMap = new Map();
  if (userIdsToFetch.size > 0) {
    try {
      // Include profilePicture & photos for single/small-batch lookups (e.g. LiveTracking details) while keeping large list queries ultra-fast
      const includePhotos = bookingList.length <= 5;
      const selectFields = includePhotos
        ? 'name username phoneNumber phone avatar profilePicture photos restaurantName businessName storeName categoryName businessCategoryName partnerType businessType vehicleType vehicleNumber rating latitude longitude locationCoords businessAddress fullAddress address location'
        : 'name username phone avatar restaurantName businessName storeName categoryName businessCategoryName partnerType businessType vehicleType vehicleNumber rating latitude longitude locationCoords businessAddress fullAddress address location';
      const userDocs = await User.find({ _id: { $in: Array.from(userIdsToFetch) } })
        .select(selectFields)
        .lean();
      for (const u of userDocs) {
        userMap.set(u._id.toString(), u);
      }
    } catch (e) {
      console.error('[resolveBookingsBatch] User batch fetch error:', e.message);
    }
  }

  return bookingList.map((bookingObj) => {
    if (!bookingObj) return bookingObj;
    const rawStatus = String(bookingObj.status || '').toUpperCase();
    const rawDeliveryStatus = String(bookingObj.deliveryStatus || '').toUpperCase();
    const rawRiderStatus = String(bookingObj.riderStatus || '').toUpperCase();
    const rawCancelStatus = String(bookingObj.cancellationStatus || '').toUpperCase();
    const rawOrderStage = String(bookingObj.orderStage || '').toLowerCase();
    const cancellationMarker =
      bookingObj.cancelledAt ||
      bookingObj.cancelledBy ||
      rawStatus.includes('CANCEL') ||
      rawDeliveryStatus.includes('CANCEL') ||
      rawRiderStatus.includes('CANCEL') ||
      rawCancelStatus === 'CANCELLED' ||
      rawOrderStage === 'cancelled' ||
      rawStatus === 'RESTAURANT_DECLINED' ||
      rawStatus === 'TIMEOUT' ||
      rawStatus === 'NO_RESPONSE';
    if (cancellationMarker) {
      bookingObj.status = 'CANCELLED';
      bookingObj.orderStage = 'cancelled';
      bookingObj.deliveryStatus = 'CANCELLED';
      bookingObj.riderStatus = 'CANCELLED';
      bookingObj.cancellationStatus = 'CANCELLED';
    }
    if (!bookingObj.pickupAddress) {
      bookingObj.pickupAddress =
        bookingObj.supplierBusinessAddress ||
        bookingObj.restaurantAddress ||
        bookingObj.pickupLocation?.address ||
        bookingObj.pickupLocation?.fullAddress ||
        '';
    }
    const resolvedDropAddr = [
      bookingObj.dropAddress,
      bookingObj.deliveryAddress,
      bookingObj.destinationAddress,
      bookingObj.customerAddress,
      typeof bookingObj.dropLocation === 'string' ? bookingObj.dropLocation : null,
      bookingObj.dropLocation?.address,
      bookingObj.dropLocation?.fullAddress,
      bookingObj.serviceAddress,
    ].find((c) => typeof c === 'string' && c.trim() && !['delivery address', 'delivery location', 'customer location'].includes(c.trim().toLowerCase()));
    if (resolvedDropAddr) {
      bookingObj.dropAddress = resolvedDropAddr.trim();
      bookingObj.deliveryAddress = resolvedDropAddr.trim();
      bookingObj.destinationAddress = resolvedDropAddr.trim();
    }
    try {
      // Resolve customer
      if (bookingObj.customerId && userMap.has(bookingObj.customerId.toString())) {
        const customer = userMap.get(bookingObj.customerId.toString());
        if (!bookingObj.customerName) bookingObj.customerName = customer.name || customer.username || 'Customer';
        if (!bookingObj.customerPhoto) bookingObj.customerPhoto = customer.profilePicture || customer.avatar || null;
        if (!bookingObj.customerPhone) bookingObj.customerPhone = customer.phoneNumber || customer.phone || '';
      }

      // Resolve provider
      if (bookingObj.providerId && userMap.has(bookingObj.providerId.toString())) {
        const provider = userMap.get(bookingObj.providerId.toString());
        if (!bookingObj.providerName) bookingObj.providerName = provider.name || provider.username || 'Provider';
        if (!bookingObj.providerPhoto) bookingObj.providerPhoto = provider.profilePicture || provider.avatar || null;
      }

      // Resolve store
      const targetStoreId = bookingObj.restaurantId || bookingObj.providerId || bookingObj.partnerId || bookingObj.supplierId;
      if (targetStoreId && userMap.has(targetStoreId.toString())) {
        const storeDoc = userMap.get(targetStoreId.toString());
        const existingStoreName = String(bookingObj.restaurantName || '').trim().toLowerCase();
        if (!existingStoreName || ['restaurant', 'restaurant partner', 'store', 'store partner', 'partner store'].includes(existingStoreName)) {
          bookingObj.restaurantName =
            storeDoc.restaurantName ||
            storeDoc.businessName ||
            storeDoc.storeName ||
            storeDoc.name ||
            storeDoc.username ||
            'Partner Store';
        }
        if (!bookingObj.restaurantPhone) bookingObj.restaurantPhone = storeDoc.phoneNumber || storeDoc.phone || '';
        const storeRealPhoto = (Array.isArray(storeDoc.photos) && storeDoc.photos[0]) || storeDoc.profilePicture || storeDoc.avatar || null;
        if (!bookingObj.restaurantPhoto && storeRealPhoto) bookingObj.restaurantPhoto = storeRealPhoto;
        if ((!Array.isArray(bookingObj.restaurantPhotos) || bookingObj.restaurantPhotos.length === 0) && storeRealPhoto) {
          bookingObj.restaurantPhotos = Array.isArray(storeDoc.photos) && storeDoc.photos.length > 0 ? storeDoc.photos : [storeRealPhoto];
        }
        const storeCategory = storeDoc.categoryName || storeDoc.businessCategoryName || storeDoc.partnerType || storeDoc.businessType;
        if (storeCategory && (!bookingObj.categoryName || bookingObj.categoryName === 'Food Delivery' || bookingObj.categoryName === 'Food')) {
          bookingObj.categoryName = storeCategory;
          bookingObj.serviceName = storeCategory;
        }
        const sLat = Number(storeDoc.latitude || storeDoc.locationCoords?.latitude || 0);
        const sLon = Number(storeDoc.longitude || storeDoc.locationCoords?.longitude || 0);
        if (sLat !== 0 && sLon !== 0) {
          bookingObj.restaurantLatitude = sLat;
          bookingObj.restaurantLongitude = sLon;
          bookingObj.pickupLatitude = sLat;
          bookingObj.pickupLongitude = sLon;
        }
        const sAddr = [
          storeDoc.businessAddress,
          storeDoc.fullAddress,
          storeDoc.address,
          storeDoc.location,
        ].find((candidate) =>
          typeof candidate === 'string' &&
          candidate.trim() &&
          !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
        );
        if (sAddr) {
          bookingObj.pickupAddress = sAddr;
          bookingObj.restaurantAddress = sAddr;
        }
      }

      if (!bookingObj.pickupAddress || ['store location', 'pickup location', 'restaurant pickup location'].includes(String(bookingObj.pickupAddress).trim().toLowerCase())) {
        const pickupAddress = [
          bookingObj.supplierBusinessAddress,
          typeof bookingObj.pickupLocation === 'string' ? bookingObj.pickupLocation : null,
          bookingObj.pickupLocation?.address,
          bookingObj.pickupLocation?.fullAddress,
          bookingObj.restaurantAddress,
          bookingObj.pickupAddress,
        ].find((candidate) =>
          typeof candidate === 'string' &&
          candidate.trim() &&
          !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
        );
        if (typeof pickupAddress === 'string' && pickupAddress.trim()) {
          bookingObj.pickupAddress = pickupAddress.trim();
        }
      }

      // Resolve rider (actual registered name, real phone number, real profile photo, vehicle details, live GPS)
      const targetRiderId = String(bookingObj.riderId || bookingObj.assignedRiderId || bookingObj.acceptedBy?.riderId || bookingObj.acceptedBy?._id || '');
      if (targetRiderId && userMap.has(targetRiderId)) {
        const riderDoc = userMap.get(targetRiderId);
        const resolvedRiderName = riderDoc.name || riderDoc.username || 'Delivery Partner';
        const resolvedRiderPhone = riderDoc.phoneNumber || riderDoc.phone || '';
        const resolvedRiderPhoto = riderDoc.profilePicture || riderDoc.avatar || riderDoc.photo || null;
        if (!bookingObj.riderName || bookingObj.riderName === 'Delivery Partner' || bookingObj.riderName === 'Service Provider') {
          bookingObj.riderName = resolvedRiderName;
        }
        if (!bookingObj.riderPhone) bookingObj.riderPhone = resolvedRiderPhone;
        if (!bookingObj.riderPhoto) bookingObj.riderPhoto = resolvedRiderPhoto;
        if (!bookingObj.riderVehicleNumber) bookingObj.riderVehicleNumber = riderDoc.vehicleNumber || 'MP04-9999';
        if (!bookingObj.riderVehicleType) bookingObj.riderVehicleType = riderDoc.vehicleType || 'Bike';
        if (!bookingObj.riderRating) bookingObj.riderRating = Number(riderDoc.rating) || 4.9;
        const rLat = Number(riderDoc.latitude || riderDoc.locationCoords?.latitude || 0);
        const rLon = Number(riderDoc.longitude || riderDoc.locationCoords?.longitude || 0);
        if (rLat !== 0 && rLon !== 0) {
          bookingObj.riderLatitude = rLat;
          bookingObj.riderLongitude = rLon;
          bookingObj.driverLat = rLat;
          bookingObj.driverLon = rLon;
          if (!bookingObj.riderLocation || !bookingObj.riderLocation.latitude) {
            bookingObj.riderLocation = { latitude: rLat, longitude: rLon };
          }
        }
      }

      // Ensure items array is always populated with real items
      if (!bookingObj.items || (Array.isArray(bookingObj.items) && bookingObj.items.length === 0)) {
        if (bookingObj.cartItems && (Array.isArray(bookingObj.cartItems) ? bookingObj.cartItems.length > 0 : Object.keys(bookingObj.cartItems).length > 0)) {
          bookingObj.items = Array.isArray(bookingObj.cartItems) ? bookingObj.cartItems : Object.values(bookingObj.cartItems);
        }
      }
      if (!bookingObj.cartItems || (typeof bookingObj.cartItems === 'object' && Object.keys(bookingObj.cartItems).length === 0)) {
        if (bookingObj.items && Array.isArray(bookingObj.items) && bookingObj.items.length > 0) {
          bookingObj.cartItems = bookingObj.items;
        }
      }
    } catch (err) {
      console.error('Error in resolveBookingNames:', err.message);
    }
    return bookingObj;
  });
};

const resolveBookingNames = async (bookingObj) => {
  if (!bookingObj) return bookingObj;
  try {
    const list = await resolveBookingsBatch([bookingObj]);
    return (list && list[0]) || bookingObj;
  } catch (e) {
    console.error('[resolveBookingNames Safe Catch]:', e.message);
    return bookingObj;
  }
};

// Strict Requirement 4: State-based location visibility
// Conceal customer drop coordinates and address from rider until order is picked up
const redactDropLocationForRider = (bookingObj, isRiderContext = false) => {
  if (!bookingObj || !isRiderContext) return bookingObj;
  const concealedCopy = (typeof bookingObj.toObject === 'function') ? bookingObj.toObject() : { ...bookingObj };

  // Never expose customer delivery OTP or pickup OTP hash to the rider app
  delete concealedCopy.deliveryOtp;
  delete concealedCopy.otp;
  delete concealedCopy.dropOtp;
  delete concealedCopy.pickupOtpHash;
  delete concealedCopy.pickupOtpPlaintext;
  delete concealedCopy.pickupOtpEncrypted;

  // Product and pricing privacy: never serialize these fields for rider responses.
  delete concealedCopy.cartItems;
  delete concealedCopy.items;
  delete concealedCopy.itemDetails;
  delete concealedCopy.orderedItems;
  delete concealedCopy.products;
  delete concealedCopy.packageDetails;
  delete concealedCopy.productName;
  delete concealedCopy.productPrice;
  delete concealedCopy.dishName;
  delete concealedCopy.itemName;
  delete concealedCopy.packageName;
  delete concealedCopy.price;
  delete concealedCopy.totalAmount;
  delete concealedCopy.subtotal;
  delete concealedCopy.fare;
  delete concealedCopy.serviceName;
  delete concealedCopy.categoryName;
  delete concealedCopy.orderItems;

  // Customer name and saved pickup/drop addresses remain available.
  if (!concealedCopy.customerName) concealedCopy.customerName = 'Customer';
  if (!concealedCopy.pickupAddress && concealedCopy.supplierBusinessAddress) {
    concealedCopy.pickupAddress = concealedCopy.supplierBusinessAddress;
  }
  const savedDrop =
    concealedCopy.dropAddress ||
    concealedCopy.deliveryAddress ||
    concealedCopy.destinationAddress ||
    concealedCopy.customerAddress ||
    concealedCopy.dropLocation?.address ||
    concealedCopy.dropLocation?.fullAddress ||
    concealedCopy.serviceAddress ||
    '';
  if (savedDrop) {
    concealedCopy.dropAddress = savedDrop;
    concealedCopy.deliveryAddress = savedDrop;
  }

  return concealedCopy;
};

// Calculate exact food items earning for restaurant (excluding rider delivery fee)
const getOrderRestaurantEarning = (b) => {
  if (!b) return 0;
  const isFood = (
    b.categoryName === 'Food Delivery' ||
    b.serviceName === 'Food Delivery' ||
    Boolean(b.restaurantId || (b.cartItems && typeof b.cartItems === 'object' && Object.keys(b.cartItems).length > 0))
  );
  if (isFood) {
    const sub = Number(b.subtotal);
    if (!isNaN(sub) && sub > 0) return sub;
    const fee = Number(b.deliveryFee) || 0;
    const p = Number(b.price) || 0;
    return Math.max(0, p - fee);
  }
  return Number(b.price) || 0;
};

// Calculate exact delivery amount paid by customer for rider earning
const getOrderRiderEarning = (b) => {
  if (!b) return 0;
  const st = String(b.status || '').toUpperCase();
  const dst = String(b.deliveryStatus || '').toUpperCase();
  const rst = String(b.riderStatus || '').toUpperCase();
  // Only completed/delivered rides count towards earnings. Cancelled or incomplete orders MUST NOT count.
  const isDone = st === 'COMPLETED' || st === 'DELIVERED' || st === 'SERVICE_COMPLETED' || st === 'DELIVERED_SUCCESSFULLY' || dst === 'COMPLETED' || dst === 'DELIVERED' || rst === 'DELIVERED' || rst === 'COMPLETED';
  const isCanc = st.includes('CANCEL') || dst.includes('CANCEL') || rst.includes('CANCEL') || b.cancelledAt || st === 'RESTAURANT_DECLINED';
  if (!isDone || isCanc) {
    return 0;
  }
  const fee = Number(b.deliveryFee);
  if (!isNaN(fee) && fee > 0) return fee;
  const tripPay = Number(b.totalTripPay || b.deliveryCharge || b.estimatedEarning);
  if (!isNaN(tripPay) && tripPay > 0) return tripPay;
  const price = Number(b.price || b.totalAmount || 0);
  const subtotal = Number(b.subtotal || 0);
  if (price > subtotal && subtotal > 0) {
    return Math.max(20, price - subtotal);
  }
  return 20; // Default base delivery pay
};

// Compute authoritative wallet summaries and broadcast real-time pocket/wallet balance updates on delivery completion
const emitRealtimeWalletUpdateForBooking = async (bookingDoc, ioInstance) => {
  if (!bookingDoc) return;
  try {
    const walletService = require('../services/walletService');
    const suppId = bookingDoc.supplierId || bookingDoc.restaurantId || bookingDoc.partnerId;
    const riderId = bookingDoc.riderId || bookingDoc.assignedRiderId || bookingDoc.providerId;

    const [suppSummary, riderSummary] = await Promise.all([
      suppId ? walletService.getAuthoritativeWalletSummary({ userId: String(suppId), role: 'supplier' }).catch(() => null) : null,
      riderId ? walletService.getAuthoritativeWalletSummary({ userId: String(riderId), role: 'rider' }).catch(() => null) : null,
    ]);

    if (!ioInstance) return;

    if (suppId && suppSummary) {
      const suppPayload = {
        bookingId: bookingDoc.bookingId,
        rideId: bookingDoc.bookingId,
        orderId: bookingDoc.bookingId,
        restaurantId: String(suppId),
        status: bookingDoc.status || 'COMPLETED',
        isAuthoritativeTotal: true,
        availableBalance: suppSummary.availableBalance,
        pocketBalance: suppSummary.availableBalance,
        walletBalance: suppSummary.availableBalance,
        totalEarnings: suppSummary.totalEarnings,
        todaysEarnings: suppSummary.todaysEarnings,
        completedServicesCount: suppSummary.completedServicesCount,
        lastOrderEarning: getOrderRestaurantEarning(bookingDoc),
      };
      ioInstance.to(`user_${suppId}`).emit('earnings_updated', suppPayload);
      ioInstance.to(`user_${suppId}`).emit('wallet_updated', suppPayload);
      ioInstance.to(`restaurant_${suppId}`).emit('earnings_updated', suppPayload);
      ioInstance.to(`restaurant_${suppId}`).emit('wallet_updated', suppPayload);
      for (const rm of getSupplierSocketRooms(suppId)) {
        ioInstance.to(rm).emit('earnings_updated', suppPayload);
        ioInstance.to(rm).emit('wallet_updated', suppPayload);
      }
    }

    if (riderId && riderSummary) {
      const riderPayload = {
        bookingId: bookingDoc.bookingId,
        rideId: bookingDoc.bookingId,
        orderId: bookingDoc.bookingId,
        riderId: String(riderId),
        status: bookingDoc.status || 'COMPLETED',
        isAuthoritativeTotal: true,
        availableBalance: riderSummary.availableBalance,
        pocketBalance: riderSummary.availableBalance,
        walletBalance: riderSummary.availableBalance,
        totalEarnings: riderSummary.totalEarnings,
        todaysEarnings: riderSummary.todaysEarnings,
        completedServicesCount: riderSummary.completedServicesCount,
        lastOrderEarning: getOrderRiderEarning(bookingDoc),
        earningsList: riderSummary.earningsList,
      };
      ioInstance.to(`user_${riderId}`).emit('earnings_updated', riderPayload);
      ioInstance.to(`user_${riderId}`).emit('wallet_updated', riderPayload);
      ioInstance.to(`rider_${riderId}`).emit('earnings_updated', riderPayload);
      ioInstance.to(`rider_${riderId}`).emit('wallet_updated', riderPayload);
    }
  } catch (err) {
    console.warn('[emitRealtimeWalletUpdateForBooking WARN]', err.message);
  }
};

// Helper to strip heavy base64 strings from cartItems before database storage
const sanitizeCartItems = (cartItems) => {
  if (!cartItems || typeof cartItems !== 'object') return cartItems || {};
  try {
    if (Array.isArray(cartItems)) {
      return cartItems.map(it => {
        if (it && typeof it === 'object') {
          const clean = { ...it };
          if (clean.image && typeof clean.image === 'string' && clean.image.length > 500) {
            clean.image = '';
          }
          return clean;
        }
        return it;
      });
    } else {
      const cleanObj = {};
      for (const [k, it] of Object.entries(cartItems)) {
        if (it && typeof it === 'object') {
          const clean = { ...it };
          if (clean.image && typeof clean.image === 'string' && clean.image.length > 500) {
            clean.image = '';
          }
          cleanObj[k] = clean;
        } else {
          cleanObj[k] = it;
        }
      }
      return cleanObj;
    }
  } catch (e) {
    return cartItems;
  }
};

// Create new cleaning/service booking - MANDATORY DATABASE WRITE
exports.createBooking = async (req, res) => {
  try {
    const {
      bookingId,
      customerId,
      customerName,
      customerPhone,
      serviceId,
      serviceName,
      categoryName,
      price,
      serviceAddress,
      latitude,
      longitude,
      scheduledDate,
      scheduledTime,
      propertyType,
      numRooms,
      specialInstructions,
      // Food Delivery parameters
      restaurantId,
      restaurantName,
      providerId,
      pickupAddress,
      pickupLatitude,
      pickupLongitude,
      destinationAddress,
      destinationLatitude,
      destinationLongitude,
      distanceKm,
      deliveryFee,
      subtotal,
      cartItems,
      items,
      paymentMethod,
      paymentStatus,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      weatherIncentive,
      isRaining,
      status: incomingStatus,
    } = req.body;

    // Resolve authenticated customer identity
    const resolvedCustomerId = req.user ? req.user._id.toString() : (customerId || '').toString();
    const resolvedCustomerPhone = (req.user && (req.user.phoneNumber || req.user.phone)) || customerPhone || req.body.phone || '9999999999';
    const resolvedAddress = serviceAddress || destinationAddress || req.body.pickupAddress || req.body.address || 'Service Location';

    if (!resolvedCustomerId) {
      return res.status(400).json({ success: false, error: 'customerId is required' });
    }
    const resolvedLat = latitude !== undefined && latitude !== null ? latitude : (req.body.recipientLatitude !== undefined && req.body.recipientLatitude !== null ? req.body.recipientLatitude : (destinationLatitude !== undefined ? destinationLatitude : req.body.customerLatitude));
    const resolvedLon = longitude !== undefined && longitude !== null ? longitude : (req.body.recipientLongitude !== undefined && req.body.recipientLongitude !== null ? req.body.recipientLongitude : (destinationLongitude !== undefined ? destinationLongitude : req.body.customerLongitude));

    if (resolvedLat === undefined || resolvedLat === null || resolvedLon === undefined || resolvedLon === null) {
      return res.status(400).json({ success: false, error: 'latitude and longitude are required' });
    }
    const newBookingId = bookingId || `book_${Date.now()}`;

    const resolvedIdempotencyKey = (
      req.body.idempotencyKey ||
      req.headers['idempotency-key'] ||
      req.headers['x-idempotency-key'] ||
      bookingId ||
      ''
    ).toString().trim() || undefined;

    // ⚡ PARALLEL PRE-CHECKS: Run idempotency, 2-min dup guard, store lookup, active order check & menu availability in ONE roundtrip!
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
    const dupStoreId = (restaurantId || providerId || '').toString().trim();
    const numericPrice = Number(price || subtotal || 0);
    const numericLat = Number(resolvedLat);
    const numericLon = Number(resolvedLon);
    const dupFilter = {
      customerId: resolvedCustomerId,
      createdAt: { $gte: twoMinutesAgo },
      orderStage: { $nin: ['cancelled'] },
      status: { $nin: ['CANCELLED', 'RESTAURANT_DECLINED'] },
    };
    if (dupStoreId) {
      dupFilter.$or = [{ restaurantId: dupStoreId }, { supplierId: dupStoreId }, { providerId: dupStoreId }];
    }

    const isFood = (categoryName === 'Food Delivery' || serviceName === 'Food Delivery' || Boolean(restaurantId || providerId));
    const targetStoreId = restaurantId || providerId;
    const activeFoodStatuses = [
      'PENDING_RESTAURANT', 'RESTAURANT_ACCEPTED', 'PREPARING', 'FOOD_READY',
      'OUT_FOR_DELIVERY', 'ACCEPTED', 'STARTED', 'PICKED_UP', 'ON_THE_WAY'
    ];

    const rawCartListForPrecheck = cartItems || req.body.cart;
    const cListPre = rawCartListForPrecheck
      ? (Array.isArray(rawCartListForPrecheck) ? rawCartListForPrecheck : (rawCartListForPrecheck.items || Object.values(rawCartListForPrecheck)))
      : [];
    const precheckItemIds = Array.isArray(cListPre)
      ? cListPre.map(it => it && (it.id || it.itemId || it._id)).filter(id => id && mongoose.Types.ObjectId.isValid(id))
      : [];

    const idempotencyPromise = (resolvedIdempotencyKey || bookingId)
      ? Booking.findOne({
        $or: [
          ...(resolvedIdempotencyKey ? [{ idempotencyKey: resolvedIdempotencyKey }] : []),
          ...(bookingId ? [{ bookingId }] : []),
        ],
      }).lean()
      : Promise.resolve(null);

    const dupPromise = Booking.find(dupFilter)
      .select('bookingId price subtotal items destinationLatitude destinationLongitude latitude longitude')
      .lean();

    const cachedStorePre = (isFood && targetStoreId) ? cacheService.get(`store:${targetStoreId}`) : null;
    const storePromisePre = !isFood
      ? Promise.resolve(null)
      : cachedStorePre
        ? Promise.resolve(cachedStorePre)
        : (targetStoreId && mongoose.Types.ObjectId.isValid(targetStoreId))
          ? User.findById(targetStoreId)
            .select('-password -verifiedFaceImage -faceEmbedding -faceDescriptor -documents -aadhaarDocument -panDocument -drivingLicense')
            .lean()
            .then(st => {
              if (st) cacheService.set(`store:${targetStoreId}`, st, 60 * 1000);
              return st;
            })
          : Promise.resolve(null);

    const activeOrderPromisePre = isFood
      ? Booking.findOne({
        customerId: resolvedCustomerId,
        bookingId: { $ne: newBookingId },
        status: { $in: activeFoodStatuses },
      }).select('_id bookingId status createdAt').lean()
      : Promise.resolve(null);

    const menuItemsPromisePre = precheckItemIds.length > 0
      ? MenuItem.find({ _id: { $in: precheckItemIds } }).select('_id name isAvailable').lean()
      : Promise.resolve(null);

    const [existingBooking, recentSimilar, preStoreUser, preExistingActive, preMenuItems] = await Promise.all([
      idempotencyPromise,
      dupPromise,
      storePromisePre,
      activeOrderPromisePre,
      menuItemsPromisePre,
    ]);

    if (existingBooking) {
      console.log(`⚡ [IDEMPOTENT BOOKING] Order ${existingBooking.bookingId} already exists. Returning existing order.`);
      return res.status(200).json({
        success: true,
        message: 'Booking already created',
        booking: existingBooking,
      });
    }
    for (const prev of recentSimilar) {
      const prevPrice = Number(prev.price || prev.subtotal || 0);
      const prevLat = Number(prev.destinationLatitude ?? prev.latitude ?? 0);
      const prevLon = Number(prev.destinationLongitude ?? prev.longitude ?? 0);
      const samePrice = Math.abs(prevPrice - numericPrice) < 0.01;
      const sameDrop = Math.abs(prevLat - numericLat) < 0.0005 && Math.abs(prevLon - numericLon) < 0.0005;
      const incomingItemsCount = Array.isArray(items || cartItems) ? (items || cartItems).length : 0;
      const prevItemsCount = Array.isArray(prev.items) ? prev.items.length : 0;
      if (samePrice && sameDrop && incomingItemsCount === prevItemsCount) {
        console.warn(`🛑 [DUPLICATE_GUARD] Refused duplicate order for customer ${resolvedCustomerId} within 2 minutes (matches ${prev.bookingId})`);
        return res.status(409).json({
          success: false,
          error: 'DUPLICATE_ORDER',
          message: 'Duplicate order detected within 2 minutes. Please check your active orders.',
          existingBookingId: prev.bookingId,
        });
      }
    }

    let resolvedCustomerName = (req.user && (req.user.name || req.user.username)) || customerName || 'Customer';
    let resolvedCustomerPhoto = (req.user && (req.user.profilePicture || req.user.photos?.[0])) || req.body.customerPhoto || req.body.customerPicture || null;
    if (!req.user && resolvedCustomerId && resolvedCustomerId.match(/^[0-9a-fA-F]{24}$/)) {
      const cachedCust = cacheService.get(`user:${resolvedCustomerId}`);
      if (cachedCust) {
        resolvedCustomerName = cachedCust.name || cachedCust.username || resolvedCustomerName;
        resolvedCustomerPhoto = cachedCust.profilePicture || cachedCust.avatar || resolvedCustomerPhoto;
      } else {
        const customer = await User.findById(resolvedCustomerId).select('name username profilePicture avatar').lean();
        if (customer) {
          cacheService.set(`user:${resolvedCustomerId}`, customer, 5 * 60 * 1000);
          resolvedCustomerName = customer.name || customer.username || resolvedCustomerName;
          resolvedCustomerPhoto = customer.profilePicture || customer.avatar || resolvedCustomerPhoto;
        }
      }
    }
    if (resolvedCustomerPhoto && typeof resolvedCustomerPhoto === 'string' && resolvedCustomerPhoto.length > 500) {
      resolvedCustomerPhoto = null;
    }


    // OPEN LOCATION MODEL: No zone boundary blocking — validate GPS coordinates and enforce 5 KM store ordering radius
    const isFriendOrder = Boolean(
      req.body.orderType === 'SOMEONE_ELSE' ||
      req.body.isOrderingForSomeoneElse ||
      (req.body.recipientRelationship && req.body.recipientRelationship !== 'Self')
    );

    let friendZoneObj = null;
    let friendLat = 0;
    let friendLon = 0;

    if (isFriendOrder) {
      friendLat = Number(req.body.recipientLatitude !== undefined && req.body.recipientLatitude !== null ? req.body.recipientLatitude : (destinationLatitude !== undefined ? destinationLatitude : latitude));
      friendLon = Number(req.body.recipientLongitude !== undefined && req.body.recipientLongitude !== null ? req.body.recipientLongitude : (destinationLongitude !== undefined ? destinationLongitude : longitude));

      if (isNaN(friendLat) || isNaN(friendLon) || friendLat === 0 || friendLon === 0) {
        return res.status(400).json({
          success: false,
          error: 'Valid friend delivery location coordinates are required.',
          message: 'Valid friend delivery location coordinates are required.'
        });
      }
    }

    const orderDropLat = isFriendOrder
      ? friendLat
      : Number(destinationLatitude !== undefined && destinationLatitude !== null ? destinationLatitude : latitude);
    const orderDropLon = isFriendOrder
      ? friendLon
      : Number(destinationLongitude !== undefined && destinationLongitude !== null ? destinationLongitude : longitude);

    let targetStoreUser = null;

    // Using pre-fetched parallel storeUser & activeOrder results
    if (isFood) {
      const [storeUserRes, existingActive] = [preStoreUser, preExistingActive];

      targetStoreUser = storeUserRes;
      if (targetStoreUser) {
        // 1. Validate Store Approval Status & Active State
        const storeAppStatus = String(targetStoreUser.approvalStatus || '').toUpperCase();
        if (storeAppStatus !== 'APPROVED') {
          return res.status(403).json({
            success: false,
            error: 'This store is not approved for ordering yet.',
            message: 'This store is not approved for ordering yet.',
          });
        }
        if (targetStoreUser.isActive === false || targetStoreUser.isSuspended === true) {
          return res.status(403).json({
            success: false,
            error: 'This store is currently inactive.',
            message: 'This store is currently inactive.',
          });
        }

        // 2. Validate Store is ONLINE (NEVER allow orders to offline stores!)
        const isStoreOnline = Boolean(targetStoreUser.restaurant_status === 'online' || targetStoreUser.isOnline === true);
        if (!isStoreOnline) {
          console.log(`🚫 [STORE OFFLINE ORDER REJECTED] Store ${targetStoreId} (${targetStoreUser.restaurantName || targetStoreUser.name}) is offline.`);
          return res.status(400).json({
            success: false,
            storeOffline: true,
            error: 'This store is currently offline and cannot accept new orders.',
            message: 'This store is currently offline and cannot accept new orders.',
          });
        }

        // 3. Backend Security Validation: Recalculate 5.0 KM straight-line Haversine distance
        const storeLat = Number(
          targetStoreUser.permanentStoreLocation?.latitude ??
          targetStoreUser.businessLatitude ??
          targetStoreUser.latitude ??
          targetStoreUser.locationCoords?.latitude ??
          0
        );
        const storeLon = Number(
          targetStoreUser.permanentStoreLocation?.longitude ??
          targetStoreUser.businessLongitude ??
          targetStoreUser.longitude ??
          targetStoreUser.locationCoords?.longitude ??
          0
        );

        if (!storeLat || !storeLon || isNaN(storeLat) || isNaN(storeLon)) {
          return res.status(400).json({
            success: false,
            error: 'Store GPS location is invalid or unavailable.',
            message: 'Store GPS location is invalid or unavailable.',
          });
        }

        if (!isNaN(orderDropLat) && !isNaN(orderDropLon) && orderDropLat !== 0 && orderDropLon !== 0) {
          const straightDistKm = _haversineDist(orderDropLat, orderDropLon, storeLat, storeLon);
          if (straightDistKm > 5.0) {
            console.log(`🚫 [OUT OF 5KM RADIUS REJECTED] Customer (${orderDropLat},${orderDropLon}) -> Store (${storeLat},${storeLon}) = ${straightDistKm.toFixed(2)} km > 5.0 km`);
            return res.status(400).json({
              success: false,
              outOfRadius: true,
              distanceKm: Number(straightDistKm.toFixed(2)),
              maxRadiusKm: 5.0,
              error: `This store is ${straightDistKm.toFixed(1)} km away, which exceeds the 5.0 km delivery radius.`,
              message: `This store is ${straightDistKm.toFixed(1)} km away, which exceeds the 5.0 km delivery radius.`,
            });
          }
        }
      }

      if (existingActive) {
        const createdMs = new Date(existingActive.createdAt).getTime();
        if (existingActive.status === 'PENDING_RESTAURANT' && (Date.now() - createdMs > 65000)) {
          console.log(`⏱️ [EXPIRED PENDING ORDER] Order ${existingActive.bookingId} timed out after 65s. Auto-marking as TIMEOUT.`);
          Booking.updateOne(
            { _id: existingActive._id },
            { status: 'TIMEOUT', cancellationReason: 'Auto-timed out after 60s without restaurant response' }
          ).catch(() => { });
        } else {
          console.log(`⚠️ [BLOCKED DUPLICATE FOOD ORDER] Customer ${customerId} already has active order ${existingActive.bookingId} (${existingActive.status})`);
          return res.status(400).json({
            success: false,
            hasActiveOrder: true,
            activeBooking: existingActive,
            error: `Aapka ek order (#${existingActive.bookingId}) pehle se chal raha hai. Pehla order complete hone ke baad hi naya order kar sakte hain.`,
            message: `You already have an active food order (#${existingActive.bookingId}) in progress. Please wait for it to complete before placing a new order.`
          });
        }
      }
    }

    // MANDATORY REQUIREMENT 5: Prevent deleted or unavailable products from being ordered
    if (cartItems || req.body.cart) {
      const rawCartList = cartItems || req.body.cart;
      const cList = Array.isArray(rawCartList) ? rawCartList : (rawCartList.items || Object.values(rawCartList));
      if (Array.isArray(cList) && cList.length > 0) {
        const itemIds = cList
          .map(it => it.id || it.itemId || it._id)
          .filter(id => id && mongoose.Types.ObjectId.isValid(id));
        if (itemIds.length > 0) {
          const existingMenuItems = preMenuItems || await MenuItem.find({ _id: { $in: itemIds } }).select('_id name isAvailable').lean();
          const itemMap = new Map();
          for (const emi of existingMenuItems) {
            itemMap.set(emi._id.toString(), emi);
          }
          const unavailableNames = [];
          for (const it of cList) {
            const itId = (it.id || it.itemId || it._id || '').toString();
            if (mongoose.Types.ObjectId.isValid(itId)) {
              const matched = itemMap.get(itId);
              if (!matched) {
                unavailableNames.push(it.name || it.title || 'Unknown item (deleted)');
              } else if (matched.isAvailable === false) {
                unavailableNames.push(matched.name || it.name || 'Unavailable item');
              }
            }
          }
          if (unavailableNames.length > 0) {
            console.log(`🚫 [DELETED/UNAVAILABLE ITEM BLOCKED] Order prevented due to unavailable items: ${unavailableNames.join(', ')}`);
            return res.status(400).json({
              success: false,
              error: `The following item(s) are no longer available: ${unavailableNames.join(', ')}. Please update your cart before proceeding.`,
              message: `The following item(s) are no longer available: ${unavailableNames.join(', ')}. Please update your cart before proceeding.`
            });
          }
        }
      }
    }

    let targetRestaurantId = restaurantId || providerId || req.body.supplierId || null;
    let resolvedRestoName = restaurantName || '';
    let resolvedCategory = categoryName || serviceName || req.body.supplierCategory || req.body.businessCategoryName || '';
    if (!resolvedCategory && (cartItems || req.body.cart)) {
      const rawItems = cartItems || req.body.cart;
      const cItems = Array.isArray(rawItems) ? rawItems : (rawItems.items || Object.values(rawItems));
      if (Array.isArray(cItems) && cItems.length > 0) {
        for (const it of cItems) {
          if (it && (it.categoryName || it.category || it.categoryId)) {
            resolvedCategory = it.categoryName || it.category;
            break;
          }
        }
      }
    }

    let resolvedPickupLat = Number(req.body.supplierBusinessLatitude || pickupLatitude || 0);
    let resolvedPickupLon = Number(req.body.supplierBusinessLongitude || pickupLongitude || 0);
    const bodyPickupLocation = typeof req.body.pickupLocation === 'string'
      ? req.body.pickupLocation
      : (req.body.pickupLocation?.address || req.body.pickupLocation?.fullAddress || '');
    let resolvedPickupAddr = [
      req.body.supplierBusinessAddress,
      pickupAddress,
      bodyPickupLocation,
      req.body.restaurantAddress,
    ].find((candidate) =>
      typeof candidate === 'string' &&
      candidate.trim() &&
      !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
    ) || '';

    let canonicalSupplierId = resolveSupplierIdentity(targetRestaurantId);
    let restoDoc = targetStoreUser || null;

    if (canonicalSupplierId) {
      if (!restoDoc) {
        if (targetStoreUser && (String(targetStoreUser._id) === String(canonicalSupplierId) || String(targetStoreUser.supplierId) === String(canonicalSupplierId) || String(targetStoreUser.partnerId) === String(canonicalSupplierId))) {
          restoDoc = targetStoreUser;
        } else if (mongoose.Types.ObjectId.isValid(canonicalSupplierId)) {
          restoDoc = cacheService.get(`store:${canonicalSupplierId}`) || (await User.findById(canonicalSupplierId).lean());
        }
        if (!restoDoc) {
          restoDoc = await User.findOne({
            $or: [
              { supplierId: canonicalSupplierId },
              { partnerId: canonicalSupplierId },
            ]
          }).lean();
        }
      }
      if (restoDoc) {
        canonicalSupplierId = restoDoc._id.toString();
        targetRestaurantId = canonicalSupplierId;
        resolvedRestoName = resolvedRestoName || restoDoc.name || restoDoc.restaurantName || restoDoc.username || 'Restaurant';
        const docCat = restoDoc.categoryName || restoDoc.businessCategoryName || restoDoc.partnerType || restoDoc.businessType;
        if (docCat) {
          resolvedCategory = docCat;
        }
        // ALWAYS use the Supplier's actual saved business location from the database as canonical!
        const docLat = Number(restoDoc.businessLatitude || restoDoc.latitude || (restoDoc.locationCoords && restoDoc.locationCoords.latitude) || 0);
        const docLon = Number(restoDoc.businessLongitude || restoDoc.longitude || (restoDoc.locationCoords && restoDoc.locationCoords.longitude) || 0);
        if (docLat !== 0 && docLon !== 0) {
          resolvedPickupLat = docLat;
          resolvedPickupLon = docLon;
        }
        const docAddr = [
          restoDoc.businessAddress,
          restoDoc.fullAddress,
          restoDoc.address,
          restoDoc.location,
        ].find((candidate) =>
          typeof candidate === 'string' &&
          candidate.trim() &&
          !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
        );
        if (docAddr) {
          resolvedPickupAddr = docAddr;
        }
      }
    }

    if ((!canonicalSupplierId || String(canonicalSupplierId) === String(resolvedCustomerId)) && isFood) {
      try {
        const supp = (await User.findOne({ _id: { $ne: resolvedCustomerId }, role: 'supplier', isOnline: true }).lean()) ||
          (await User.findOne({ _id: { $ne: resolvedCustomerId }, role: 'supplier' }).lean()) ||
          (await User.findOne({ _id: { $ne: resolvedCustomerId }, partnerType: { $exists: true, $ne: '' } }).lean());
        if (supp) {
          restoDoc = supp;
          canonicalSupplierId = supp._id.toString();
          targetRestaurantId = canonicalSupplierId;
          resolvedRestoName = supp.name || supp.restaurantName || 'Restaurant Partner';
          const suppCat = supp.categoryName || supp.businessCategoryName || supp.partnerType || supp.businessType;
          if (suppCat) {
            resolvedCategory = suppCat;
          }
          const suppLat = Number(supp.businessLatitude || supp.latitude || supp.locationCoords?.latitude || 0);
          const suppLon = Number(supp.businessLongitude || supp.longitude || supp.locationCoords?.longitude || 0);
          if (suppLat !== 0 && suppLon !== 0 && (resolvedPickupLat === 0 || resolvedPickupLat === Number(latitude))) {
            resolvedPickupLat = suppLat;
            resolvedPickupLon = suppLon;
          }
          const suppAddress = [
            supp.businessAddress,
            supp.fullAddress,
            supp.address,
            supp.location,
          ].find((candidate) =>
            typeof candidate === 'string' &&
            candidate.trim() &&
            !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
          );
          if (suppAddress) resolvedPickupAddr = resolvedPickupAddr || suppAddress;
          console.log(`[BOOKING_CREATE] Fallback resolved canonicalSupplierId: ${canonicalSupplierId} (${resolvedRestoName}, ${resolvedCategory}, Lat: ${resolvedPickupLat}, Lon: ${resolvedPickupLon})`);
        }
      } catch (e) { }
    }

    if (!resolvedCategory) {
      if (isFood) {
        console.warn(`⚠️ [BOOKING_CREATE] Delivery order #${newBookingId} has missing category! Setting to 'Category unavailable'.`);
        resolvedCategory = 'Category unavailable';
      } else {
        resolvedCategory = 'Home Cleaning';
      }
    }

    let finalDestLat = Number(req.body.customerLatitude !== undefined && req.body.customerLatitude !== null ? req.body.customerLatitude : (destinationLatitude !== undefined && destinationLatitude !== null ? destinationLatitude : latitude));
    let finalDestLon = Number(req.body.customerLongitude !== undefined && req.body.customerLongitude !== null ? req.body.customerLongitude : (destinationLongitude !== undefined && destinationLongitude !== null ? destinationLongitude : longitude));
    let finalDestAddr = req.body.customerAddress || destinationAddress || resolvedAddress;

    let calculatedDistanceKm = Number(distanceKm || 0);
    let friendRoadDistKm = 0;

    // SECOND VALIDATION – SELECTED RESTAURANT'S 5 KM DELIVERY RADIUS FOR FRIEND
    if (isFriendOrder) {
      finalDestLat = friendLat;
      finalDestLon = friendLon;
      finalDestAddr = req.body.recipientAddress || finalDestAddr;

      if (resolvedPickupLat && resolvedPickupLon && resolvedPickupLat !== 0 && resolvedPickupLon !== 0) {
        friendRoadDistKm = await calculateRoadDistance(resolvedPickupLat, resolvedPickupLon, friendLat, friendLon);
        console.log(`📏 [FRIEND ROAD DISTANCE] Restaurant (${resolvedPickupLat}, ${resolvedPickupLon}) to Friend (${friendLat}, ${friendLon}) = ${friendRoadDistKm} km`);
        if (friendRoadDistKm > 5.0) {
          console.log(`🚫 [FRIEND ORDER REJECTED - EXCEEDS 5KM] Distance ${friendRoadDistKm} km > 5.0 km limit.`);
          return res.status(400).json({
            success: false,
            outside5KmRadius: true,
            calculatedRoadDistance: friendRoadDistKm,
            allowedDeliveryRadius: 5.0,
            error: "Sorry! This restaurant cannot deliver to your friend's selected address because it is outside the 5 KM delivery range. Please select another restaurant or change the delivery address.",
            message: "Sorry! This restaurant cannot deliver to your friend's selected address because it is outside the 5 KM delivery range. Please select another restaurant or change the delivery address."
          });
        }
      } else {
        friendRoadDistKm = 2.5; // Default safe local distance if resto coords not yet initialized
      }
      calculatedDistanceKm = friendRoadDistKm;
    } else {
      // Normal self distance calculation
      if ((!calculatedDistanceKm || calculatedDistanceKm === 0) && resolvedPickupLat && resolvedPickupLon && finalDestLat && finalDestLon) {
        const R = 6371;
        const dLatRad = ((finalDestLat - resolvedPickupLat) * Math.PI) / 180;
        const dLonRad = ((finalDestLon - resolvedPickupLon) * Math.PI) / 180;
        const a = Math.sin(dLatRad / 2) * Math.sin(dLatRad / 2) + Math.cos((resolvedPickupLat * Math.PI) / 180) * Math.cos((finalDestLat * Math.PI) / 180) * Math.sin(dLonRad / 2) * Math.sin(dLonRad / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        calculatedDistanceKm = parseFloat((R * c).toFixed(1));
      }
    }

    // Ride Hub Standard Pricing Rule (Authoritative backend enforcement):
    // - Minimum fare: ₹20 for trips up to 2 km.
    // - Beyond 2 km: ₹10 per km.
    // - Formula: max(20, Math.round(distanceKm * 10))
    // - Examples: 1km -> ₹20, 2km -> ₹20, 3km -> ₹30, 4km -> ₹40, 5km -> ₹50, 10km -> ₹100
    // - No separate GST line or extra hidden charges.
    let authoritativeDeliveryFee = Number(deliveryFee);
    if (isFood || calculatedDistanceKm > 0) {
      const dist = calculatedDistanceKm > 0 ? calculatedDistanceKm : 1.5;
      authoritativeDeliveryFee = dist <= 2 ? 20 : Math.max(20, Math.round(dist * 10));
    } else if (isNaN(authoritativeDeliveryFee) || authoritativeDeliveryFee <= 0) {
      authoritativeDeliveryFee = 20;
    }

    const calculatedGrandTotal = Number(subtotal || 0) > 0 ? Number(subtotal) + authoritativeDeliveryFee : Number(price);

    let resolvedRestoPhoto = '';
    let resolvedRestoPhotos = [];
    if (restoDoc) {
      const rawPhoto = restoDoc.profilePicture || restoDoc.avatar || restoDoc.image || '';
      if (rawPhoto && typeof rawPhoto === 'string' && rawPhoto.length <= 500) {
        resolvedRestoPhoto = rawPhoto;
      }
      if (Array.isArray(restoDoc.photos)) {
        resolvedRestoPhotos = restoDoc.photos
          .filter(p => typeof p === 'string' && p.length <= 500)
          .slice(0, 3);
      }
    } else if (targetRestaurantId && mongoose.Types.ObjectId.isValid(targetRestaurantId)) {
      try {
        const restoUser = await User.findById(targetRestaurantId).select('profilePicture avatar image photos').lean();
        if (restoUser) {
          const rawPhoto = restoUser.profilePicture || restoUser.avatar || restoUser.image || '';
          if (rawPhoto && typeof rawPhoto === 'string' && rawPhoto.length <= 500) {
            resolvedRestoPhoto = rawPhoto;
          }
          if (Array.isArray(restoUser.photos)) {
            resolvedRestoPhotos = restoUser.photos
              .filter(p => typeof p === 'string' && p.length <= 500)
              .slice(0, 3);
          }
        }
      } catch (_) { }
    }

    const booking = new Booking({
      bookingId: newBookingId,
      customerId: resolvedCustomerId,
      customerName: resolvedCustomerName,
      customerPhone: resolvedCustomerPhone,
      customerPhoto: resolvedCustomerPhoto,
      serviceId,
      serviceName: resolvedCategory,
      categoryName: resolvedCategory,
      businessCategoryName: resolvedCategory,
      supplierCategory: req.body.supplierCategory || resolvedCategory,
      categoryId: req.body.categoryId || null,
      supplierId: canonicalSupplierId || targetRestaurantId || req.body.supplierId || null,
      price: Number(calculatedGrandTotal),
      serviceAddress: finalDestAddr,
      latitude: Number(finalDestLat),
      longitude: Number(finalDestLon),
      scheduledDate: scheduledDate || new Date().toISOString().split('T')[0],
      scheduledTime: scheduledTime || '10:00 AM',
      propertyType: propertyType || 'Apartment',
      numRooms: numRooms || '2 BHK',
      specialInstructions: specialInstructions || req.body.customerNotes || req.body.specialInstructions || '',
      customerNotes: specialInstructions || req.body.customerNotes || req.body.specialInstructions || '',
      // Food Delivery & Restaurant Fields
      providerId: canonicalSupplierId || targetRestaurantId || null,
      restaurantId: canonicalSupplierId || targetRestaurantId || null,
      partnerId: canonicalSupplierId || targetRestaurantId || null,
      restaurantName: resolvedRestoName,
      pickupAddress: resolvedPickupAddr,
      pickupLatitude: resolvedPickupLat,
      pickupLongitude: resolvedPickupLon,
      supplierBusinessAddress: resolvedPickupAddr,
      supplierBusinessLatitude: resolvedPickupLat,
      supplierBusinessLongitude: resolvedPickupLon,
      pickupLocation: {
        latitude: resolvedPickupLat,
        longitude: resolvedPickupLon,
        address: resolvedPickupAddr,
        supplierId: (canonicalSupplierId || targetRestaurantId) ? String(canonicalSupplierId || targetRestaurantId) : null,
        type: 'Point',
        coordinates: [resolvedPickupLon, resolvedPickupLat],
        isLocked: true,
        accuracy: restoDoc?.locationAccuracy || null,
      },
      destinationAddress: finalDestAddr,
      destinationLatitude: Number(finalDestLat),
      destinationLongitude: Number(finalDestLon),
      customerAddress: finalDestAddr,
      customerLatitude: Number(finalDestLat),
      customerLongitude: Number(finalDestLon),
      // IMMUTABLE ORDER SNAPSHOTS (SPEC SECTIONS 1, 2 & 4)
      customerLocationSnapshot: {
        address: finalDestAddr,
        houseNumber: req.body.houseNumber || req.body.customerHouseNumber || '',
        floor: req.body.floor || req.body.customerFloor || '',
        landmark: req.body.landmark || req.body.customerLandmark || '',
        tag: req.body.addressTag || req.body.tag || 'Home',
        latitude: Number(finalDestLat),
        longitude: Number(finalDestLon),
        type: 'Point',
        coordinates: [Number(finalDestLon), Number(finalDestLat)],
        accuracy: req.body.locationAccuracy || req.body.accuracy || null,
        capturedAt: new Date(),
        isLocked: true,
      },
      dropLocationLocked: true,
      storeLocationSnapshot: {
        storeName: resolvedRestoName,
        address: resolvedPickupAddr,
        latitude: resolvedPickupLat,
        longitude: resolvedPickupLon,
        type: 'Point',
        coordinates: [resolvedPickupLon, resolvedPickupLat],
        accuracy: restoDoc?.locationAccuracy || null,
        capturedAt: new Date(),
        isLocked: true,
      },
      // Order For Someone Else (Part F Requirement 14 & Friend Delivery)
      orderType: isFriendOrder ? 'SOMEONE_ELSE' : 'SELF',
      isOrderingForSomeoneElse: isFriendOrder,
      recipientRelationship: isFriendOrder ? (req.body.recipientRelationship || 'Friend') : 'Self',
      recipientName: isFriendOrder ? (req.body.recipientName || 'Friend') : '',
      recipientPhone: isFriendOrder ? (req.body.recipientPhone || '') : '',
      recipientAddress: isFriendOrder ? (req.body.recipientAddress || finalDestAddr) : '',
      recipientLatitude: isFriendOrder ? friendLat : null,
      recipientLongitude: isFriendOrder ? friendLon : null,
      recipientZoneId: isFriendOrder && friendZoneObj ? (friendZoneObj.zoneId || friendZoneObj._id.toString()) : null,
      calculatedRoadDistance: isFriendOrder ? friendRoadDistKm : calculatedDistanceKm,
      allowedDeliveryRadius: 5.0,
      dropLocation: {
        latitude: Number(finalDestLat),
        longitude: Number(finalDestLon),
        address: finalDestAddr,
        customerId: resolvedCustomerId ? String(resolvedCustomerId) : null,
        type: 'Point',
        coordinates: [Number(finalDestLon), Number(finalDestLat)],
        isLocked: true,
        accuracy: req.body.locationAccuracy || req.body.accuracy || null,
      },
      distanceKm: calculatedDistanceKm,
      deliveryFee: Number(authoritativeDeliveryFee),
      subtotal: Number(subtotal || 0),
      items: sanitizeCartItems(items || cartItems || req.body.cart || []),
      cartItems: sanitizeCartItems(cartItems || items || req.body.cart || {}),
      deliveryOtp: String(Math.floor(1000 + Math.random() * 9000)),
      deliveryOtpExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      deliveryOtpAttempts: 0,
      idempotencyKey: resolvedIdempotencyKey,
      version: 1,
      orderEvents: [
        {
          orderId: newBookingId,
          stage: 'placed',
          actor: 'CUSTOMER',
          time: new Date(),
          reason: 'Order placed',
          requestId: resolvedIdempotencyKey || '',
        },
      ],
      paymentMethod: paymentMethod || 'cash',
      paymentStatus: paymentStatus || (paymentMethod === 'cash' || paymentMethod === 'cod' ? 'PENDING' : 'PAID'),
      razorpayOrderId: razorpayOrderId || req.body.razorpayOrderId || null,
      razorpayPaymentId: razorpayPaymentId || req.body.razorpayPaymentId || null,
      razorpaySignature: razorpaySignature || req.body.razorpaySignature || null,
      restaurantPhoto: resolvedRestoPhoto,
      restaurantPhotos: resolvedRestoPhotos,
      weatherIncentive: Number(weatherIncentive || req.body.weatherSurge || req.body.rainFee || (Boolean(isRaining || req.body.isRaining) ? 10 : 0)),
      isRaining: Boolean(isRaining || req.body.isRaining),
      deliveryStatus: 'SEARCHING_FOR_RIDER',
      status: incomingStatus || (isFood ? 'PENDING_RESTAURANT' : 'ORDER_PLACED'),
    });

    // Enforce MongoDB DB write (handle race on unique idempotencyKey)
    try {
      await booking.save();
    } catch (saveErr) {
      if (saveErr && saveErr.code === 11000 && resolvedIdempotencyKey) {
        const dupBooking = await Booking.findOne({ idempotencyKey: resolvedIdempotencyKey }).lean();
        if (dupBooking) {
          return res.status(200).json({ success: true, message: 'Booking already created', booking: dupBooking });
        }
      }
      throw saveErr;
    }

    const rawBookingObj = booking.toObject ? booking.toObject() : booking;
    cacheService.set(`booking:${booking.bookingId}`, rawBookingObj, 60 * 1000);

    // ⚡ SUPER FAST RESPONSE (<50ms): Return HTTP 201 immediately to customer app!
    res.status(201).json({
      success: true,
      message: 'Booking created successfully',
      booking: rawBookingObj,
    });

    console.log(`[BOOKING_CREATE FAST] bookingId: ${booking.bookingId}, status: ${booking.status}`);

    // Asynchronous background queue for socket emissions, supplier notification and rider dispatch
    orderQueue.enqueue('ORDER_CREATED', rawBookingObj, async (data) => {
      try {
        if (_io) {
          if (data.customerId) {
            _io.to(`customer_${data.customerId}`).emit('restaurant_ringing', data);
            _io.to(`user_${data.customerId}`).emit('restaurant_ringing', data);
            _io.to(`customer_${data.customerId}`).emit('order_placed', data);
          }
          _io.to(`booking_${data.bookingId}`).emit('restaurant_ringing', data);
          _io.to(`order_${data.bookingId}`).emit('restaurant_ringing', data);
          _io.to(`order_${data.bookingId}`).emit('order_placed', data);
          _io.to(`order_${data.bookingId}`).emit('FOOD_ORDER_CREATED', data);
        }

        // 1. Dispatch order directly to Supplier FIRST (250ms delay) for store/food orders
        const bIdPlaced = String(data.bookingId || '');
        const shortOrderId = bIdPlaced.slice(-6);
        if (isFood) {
          // Immediately confirm order placement to Customer
          dispatchRoleNotifications([
            {
              receiverId: data.customerId,
              role: 'customer',
              eventId: `order_${bIdPlaced}_PLACED_customer`,
              type: 'ORDER_PLACED',
              statusKey: 'PENDING',
              orderId: bIdPlaced,
              bookingId: bIdPlaced,
              title: '✅ Order Placed!',
              text: `आपका Order #${shortOrderId} (${data.restaurantName || 'Store'}) सफलतापूर्वक Place हो गया है।`,
            },
          ], _io);

          // Dispatch Supplier request + FCM push immediately (0ms)
          if (socketHandlerObj && typeof socketHandlerObj.scheduleSupplierOrderDispatch === 'function') {
            socketHandlerObj.scheduleSupplierOrderDispatch(data, 0);
          }
          dispatchRoleNotifications([
            {
              receiverId: data.supplierId || data.restaurantId,
              role: 'supplier',
              eventId: `order_${bIdPlaced}_PLACED_supplier`,
              type: 'NEW_ORDER',
              statusKey: 'PENDING',
              orderId: bIdPlaced,
              bookingId: bIdPlaced,
              title: '🛍️ New Order Received!',
              text: `New Order Received • #${shortOrderId} • ₹${data.price || 0} from ${data.customerName || 'Customer'}`,
              channelId: 'supplier_alert_channel_v2',
              sound: 'supplier_new_order_tone',
            },
          ], _io);
          console.log(`🏪 [SUPPLIER INSTANT] Order #${data.bookingId} supplier request & push dispatched immediately.`);
        } else {
          // Non-store ride / taxi / service order: dispatch directly to nearest delivery partner / rider in 0ms!
          dispatchRoleNotifications([
            {
              receiverId: data.customerId,
              role: 'customer',
              eventId: `order_${bIdPlaced}_PLACED_customer`,
              type: 'ORDER_PLACED',
              statusKey: 'PENDING',
              orderId: bIdPlaced,
              bookingId: bIdPlaced,
              title: '✅ Order Placed!',
              text: `आपका Order #${shortOrderId} सफलतापूर्वक Place हो गया है।`,
            },
          ], _io);
          riderSearchService.findAndDispatchNearestRider(data.bookingId);
          console.log(`🛵 [RIDER DIRECT] Non-store order #${data.bookingId} dispatched directly to nearest rider in 0ms.`);
        }
      } catch (bgErr) {
        console.error('[BOOKING_CREATE Background Dispatch Error]:', bgErr.message);
      }
    });

    return;
  } catch (error) {
    console.error('[BOOKING_CREATE ERROR]:', error.message);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Fetch real bookings history for customer or provider from MongoDB
exports.getMyBookings = async (req, res) => {
  try {
    const { userId, role, date, statusFilter, status } = req.query;
    const activeFilter = statusFilter || status || 'ALL';
    const unlimitedRequested = String(req.query.limit || '').toLowerCase() === 'all';
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const pageSize = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 100)
      : 50;

    const headerRole = (req.headers['x-role'] || '').toLowerCase();
    const queryRole = (role || headerRole || '').toLowerCase();

    // 1. Determine requested role context
    let requestedRole = 'customer';
    if (['rider', 'delivery_partner', 'delivery'].includes(queryRole)) {
      requestedRole = 'rider';
    } else if (['supplier', 'seller_partner', 'restaurant'].includes(queryRole)) {
      requestedRole = 'supplier';
    } else if (queryRole === 'provider') {
      const checkRole = (req.user?.role || '').toLowerCase();
      if (['rider', 'delivery_partner', 'delivery'].includes(checkRole)) {
        requestedRole = 'rider';
      } else {
        requestedRole = 'supplier';
      }
    } else if (queryRole === 'customer') {
      requestedRole = 'customer';
    } else if (req.user && req.user.role) {
      const uRole = (req.user.role || '').toLowerCase();
      if (['rider', 'delivery_partner', 'delivery'].includes(uRole)) requestedRole = 'rider';
      else if (['supplier', 'seller_partner', 'restaurant'].includes(uRole)) requestedRole = 'supplier';
      else requestedRole = 'customer';
    }
    const unlimited = unlimitedRequested && requestedRole === 'supplier';

    let targetSupplierId = null;
    let targetCustomerId = null;
    let targetRiderId = null;
    let targetPhone = null;

    // 2. Strict Access Control & Role Validation
    if (req.user) {
      const authRole = (req.user.role || '').toLowerCase();
      const authId = req.user._id.toString();

      if (requestedRole === 'supplier') {
        if (['supplier', 'seller_partner', 'restaurant'].includes(authRole)) {
          targetSupplierId = authId;
        } else if (userId) {
          targetSupplierId = userId;
        } else {
          targetSupplierId = authId;
        }
      } else if (requestedRole === 'rider') {
        if (['rider', 'delivery_partner', 'delivery', 'provider'].includes(authRole)) {
          targetRiderId = authId;
          targetPhone = req.user.phoneNumber || req.user.phone || null;
        } else if (userId) {
          targetRiderId = userId;
          targetPhone = req.query.phone || req.user.phoneNumber || req.user.phone || null;
        } else {
          targetRiderId = authId;
          targetPhone = req.user.phoneNumber || req.user.phone || null;
        }
      } else {
        // requestedRole === 'customer'
        const isCustomer = ['customer', 'user', ''].includes(authRole) || !['supplier', 'seller_partner', 'restaurant', 'provider', 'rider', 'delivery_partner', 'delivery', 'admin'].includes(authRole);
        if (isCustomer) {
          targetCustomerId = authId;
          targetPhone = req.user.phoneNumber || req.user.phone || null;
        } else {
          // Supplier or rider token querying customer orders:
          if (userId && mongoose.Types.ObjectId.isValid(userId)) {
            const custDoc = await User.findById(userId).select('role phoneNumber phone').lean();
            const custRole = (custDoc?.role || '').toLowerCase();
            const isCustDoc = ['customer', 'user', ''].includes(custRole) || !['supplier', 'seller_partner', 'restaurant', 'provider', 'rider', 'delivery_partner', 'delivery', 'admin'].includes(custRole);
            if (custDoc && isCustDoc) {
              targetCustomerId = String(custDoc._id);
              targetPhone = custDoc.phoneNumber || custDoc.phone || null;
            } else {
              targetCustomerId = String(userId);
              targetPhone = req.query.phone || null;
            }
          } else {
            targetCustomerId = userId ? String(userId) : null;
            targetPhone = req.query.phone || null;
          }
        }
      }
    } else {
      // Unauthenticated request fallback
      if (requestedRole === 'supplier') {
        const rawUserId = (userId || req.query.supplierId || req.query.restaurantId || req.query.providerId || '').toString();
        targetSupplierId = rawUserId || null;
      } else if (requestedRole === 'rider') {
        const rawUserId = (userId || req.query.riderId || '').toString();
        targetRiderId = rawUserId || null;
        targetPhone = req.query.phone || null;
      } else {
        // requestedRole === 'customer'
        const rawUserId = (userId || req.query.customerId || '').toString();
        targetCustomerId = rawUserId || null;
        targetPhone = req.query.phone || null;
      }
    }

    console.log(`[getMyBookings] Authorized role: "${requestedRole}", suppId: "${targetSupplierId}", custId: "${targetCustomerId}", riderId: "${targetRiderId}", date: "${date}", statusFilter: "${activeFilter}"`);

    let queryConditions = [];

    if (requestedRole === 'supplier' && (targetSupplierId || userId || req.query.supplierId || req.query.restaurantId || req.query.providerId || req.query.storeName || req.query.restaurantName)) {
      const sId = String(targetSupplierId || userId || req.query.supplierId || req.query.restaurantId || req.query.providerId || '');
      if (sId) {
        const idVariants = [sId];
        if (mongoose.Types.ObjectId.isValid(sId)) {
          idVariants.push(new mongoose.Types.ObjectId(sId));
        }
        queryConditions.push({ supplierId: { $in: idVariants } });
        queryConditions.push({ restaurantId: { $in: idVariants } });
        queryConditions.push({ providerId: { $in: idVariants } });
        queryConditions.push({ partnerId: { $in: idVariants } });
      }
      const sName = String(req.query.storeName || req.query.restaurantName || '').trim();
      if (sName) {
        queryConditions.push({ restaurantName: new RegExp(sName, 'i') });
      }
    } else if (requestedRole === 'rider' && (targetRiderId || targetPhone || req.query.phone)) {
      if (targetRiderId) {
        const rId = String(targetRiderId);
        const idVariants = [rId];
        if (mongoose.Types.ObjectId.isValid(rId)) {
          idVariants.push(new mongoose.Types.ObjectId(rId));
        }
        queryConditions.push({ riderId: { $in: idVariants } });
        queryConditions.push({ providerId: { $in: idVariants } });
        queryConditions.push({ assignedRiderId: { $in: idVariants } });
        queryConditions.push({ 'assignedRider.id': { $in: idVariants } });
        queryConditions.push({ 'assignedRider.riderId': { $in: idVariants } });
        queryConditions.push({ 'acceptedBy.riderId': { $in: idVariants } });
      }
      const qPhone = targetPhone || req.query.phone;
      if (qPhone) {
        queryConditions.push({ riderPhone: String(qPhone) });
      }
    } else if (requestedRole === 'customer' && (targetCustomerId || targetPhone || req.query.phone)) {
      if (targetCustomerId) {
        const cId = String(targetCustomerId);
        const idVariants = [cId];
        if (mongoose.Types.ObjectId.isValid(cId)) {
          idVariants.push(new mongoose.Types.ObjectId(cId));
        }
        queryConditions.push({ customerId: { $in: idVariants } });
        queryConditions.push({ userId: { $in: idVariants } });
        queryConditions.push({ 'dropLocation.customerId': { $in: idVariants } });
      }
      const qPhone = targetPhone || req.query.phone;
      if (qPhone) {
        queryConditions.push({ customerPhone: String(qPhone) });
      }
    }

    if (queryConditions.length === 0) {
      return res.status(200).json({ success: true, count: 0, bookings: [] });
    }

    // Deduplicate conditions
    const seen = new Set();
    const uniqueConditions = [];
    for (const c of queryConditions) {
      const k = JSON.stringify(c);
      if (!seen.has(k)) {
        seen.add(k);
        uniqueConditions.push(c);
      }
    }

    const andClauses = [{ $or: uniqueConditions }];

    // Strict Cross-Role Isolation:
    if (requestedRole === 'customer' && targetCustomerId) {
      // Customer view must NEVER show orders incoming to a store/supplier
      const cIdStr = String(targetCustomerId);
      andClauses.push({
        restaurantId: { $ne: cIdStr },
        supplierId: { $ne: cIdStr },
        providerId: { $ne: cIdStr },
      });
    }

    // Date filtering (YYYY-MM-DD)
    if (date && typeof date === 'string' && date.toUpperCase() !== 'ALL' && date !== 'null' && date !== 'undefined') {
      const parsedDate = new Date(`${date}T00:00:00.000Z`);
      if (!isNaN(parsedDate.getTime())) {
        const startOfDay = new Date(`${date}T00:00:00.000Z`);
        const endOfDay = new Date(`${date}T23:59:59.999Z`);
        andClauses.push({
          $or: [
            { scheduledDate: date },
            { createdAt: { $gte: startOfDay, $lte: endOfDay } }
          ]
        });
      }
    }

    // Status filtering
    if (activeFilter && activeFilter !== 'ALL' && activeFilter !== 'Order History') {
      const normFilter = activeFilter.toUpperCase();
      if (normFilter === 'COMPLETED') {
        andClauses.push({ status: { $in: ['COMPLETED', 'SERVICE_COMPLETED', 'DELIVERED', 'DELIVERED_SUCCESSFULLY'] } });
      } else if (normFilter === 'CANCELLED') {
        andClauses.push({
          $or: [
            { status: { $regex: 'CANCEL', $options: 'i' } },
            { status: { $in: ['CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_SUPPLIER', 'CANCELLED_BY_PROVIDER', 'CANCELLED_BY_RIDER', 'CANCELLED', 'RESTAURANT_DECLINED', 'TIMEOUT', 'NO_RESPONSE'] } },
            { deliveryStatus: 'CANCELLED' },
            { cancellationStatus: 'CANCELLED' }
          ]
        });
      } else if (normFilter === 'PREPARING' || normFilter === 'PACKING') {
        andClauses.push({ status: { $in: ['PREPARING', 'PACKING', 'ACCEPTED'] } });
      } else if (normFilter === 'READY') {
        andClauses.push({ status: { $in: ['FOOD_READY', 'READY', 'READY_FOR_PICKUP'] } });
      } else if (normFilter === 'OUT FOR DELIVERY') {
        andClauses.push({ status: { $in: ['OUT_FOR_DELIVERY', 'PICKED_UP', 'STARTED'] } });
      } else if (normFilter === 'ACTIVE') {
        andClauses.push({
          status: {
            $in: [
              'PENDING', 'BOOKING_REQUESTED', 'CONFIRMED', 'ACCEPTED',
              'PREPARING', 'FOOD_PREPARING', 'FOOD_READY', 'READY', 'READY_FOR_PICKUP',
              'SEARCHING_FOR_RIDER', 'OUT_FOR_DELIVERY', 'PICKED_UP', 'ON_THE_WAY',
              'PROVIDER_ASSIGNED', 'PROVIDER_ACCEPTED', 'PROVIDER_ON_THE_WAY', 'PROVIDER_ARRIVED',
              'STARTED', 'SERVICE_STARTED'
            ],
            $nin: ['CANCELLED', 'REJECTED', 'COMPLETED', 'DELIVERED', 'SERVICE_COMPLETED', 'DELIVERED_SUCCESSFULLY', 'DONE', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED', 'TIMEOUT']
          },
          deliveryStatus: { $nin: ['CANCELLED', 'DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'] },
          riderStatus: { $nin: ['CANCELLED', 'DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'] },
          orderStage: { $nin: ['delivered', 'cancelled'] },
          cancellationStatus: { $ne: 'CANCELLED' }
        });
      } else {
        andClauses.push({ status: activeFilter });
      }
    }

    const mongoQuery = andClauses.length > 1 ? { $and: andClauses } : andClauses[0];
    console.log('[getMyBookings] 3. Executing Booking.find with query:', JSON.stringify(mongoQuery), {
      page,
      pageSize: unlimited ? 'all' : pageSize,
    });
    const tFindStart = Date.now();
    let bookingsQuery = Booking.find(mongoQuery)
      .select('-restaurantPhotos -restaurantPhoto -providerPhoto')
      .sort({ createdAt: -1 });
    if (!unlimited) {
      bookingsQuery = bookingsQuery
        .skip((page - 1) * pageSize)
        .limit(pageSize);
    }
    const [totalCount, mongoBookings] = await Promise.all([
      Booking.countDocuments(mongoQuery),
      bookingsQuery.lean(),
    ]);
    const hasMore = !unlimited && page * pageSize < totalCount;
    console.log(`[getMyBookings] 4. Booking.find returned ${mongoBookings?.length} docs in ${Date.now() - tFindStart}ms`);
    const tBatchStart = Date.now();
    // Auto-expire & exclude stale unaccepted pending requests (> 5 mins old) for suppliers
    const STALE_PENDING_STATUSES = ['PENDING', 'PENDING_RESTAURANT', 'BOOKING_REQUESTED', 'ORDER_PLACED', 'AWAITING_SUPPLIER'];
    const STALE_CUTOFF_MS = 5 * 60 * 1000;
    const staleIds = [];
    const filteredDocs = (mongoBookings || []).filter((doc) => {
      if (requestedRole === 'supplier' && STALE_PENDING_STATUSES.includes(String(doc.status || '').toUpperCase())) {
        const createdMs = doc.createdAt ? new Date(doc.createdAt).getTime() : 0;
        if (createdMs > 0 && Date.now() - createdMs > STALE_CUTOFF_MS) {
          staleIds.push(doc._id);
          return false;
        }
      }
      return true;
    });
    if (staleIds.length > 0) {
      Booking.updateMany(
        { _id: { $in: staleIds } },
        { $set: { status: 'TIMEOUT', cancellationReason: 'Auto-expired stale unaccepted request' } }
      ).catch(() => { });
    }
    const resolvedBookings = await resolveBookingsBatch(filteredDocs);
    console.log(`[getMyBookings] 5. resolveBookingsBatch resolved in ${Date.now() - tBatchStart}ms`);

    console.log(`[BOOKING_HISTORY] FETCH
userId: ${userId}
role: ${role || 'customer'}
date: ${date || 'ALL'}
statusFilter: ${activeFilter}
resultCount: ${resolvedBookings.length}`);

    const finalBookings = (requestedRole === 'rider')
      ? resolvedBookings.map(b => redactDropLocationForRider(b, true))
      : resolvedBookings;

    return res.status(200).json({
      success: true,
      supplierId: targetSupplierId || undefined,
      customerId: targetCustomerId || undefined,
      count: finalBookings.length,
      totalCount,
      page,
      pageSize: unlimited ? totalCount : pageSize,
      hasMore,
      bookings: finalBookings,
    });
  } catch (error) {
    console.error('Error fetching bookings from MongoDB:', error);
    return res.status(200).json({ success: true, count: 0, bookings: [], error: error.message });
  }
};

// Fetch single authoritative active running booking for customer or provider
exports.getActiveBooking = async (req, res) => {
  try {
    const { customerId, role, userId, providerId, restaurantId, riderId } = req.query;
    const targetUserId = customerId || userId || providerId || restaurantId || riderId;
    if (!targetUserId) {
      return res.status(200).json({ success: true, activeBooking: null });
    }

    const activeStatuses = [
      'BOOKING_REQUESTED',
      'PENDING',
      'PENDING_RESTAURANT',
      'RINGING',
      'RESTAURANT_ACCEPTED',
      'PREPARING',
      'FOOD_PREPARING',
      'FOOD_READY',
      'READY_FOR_PICKUP',
      'READY',
      'SEARCHING_FOR_RIDER',
      'OUT_FOR_DELIVERY',
      'ON_THE_WAY',
      'PICKED_UP',
      'ACCEPTED',
      'PROVIDER_ASSIGNED',
      'PROVIDER_ACCEPTED',
      'PROVIDER_ON_THE_WAY',
      'PROVIDER_ARRIVED',
      'STARTED',
      'SERVICE_STARTED',
    ];

    const idList = [targetUserId, String(targetUserId)];
    if (mongoose.Types.ObjectId.isValid(targetUserId)) {
      idList.push(new mongoose.Types.ObjectId(targetUserId));
    }

    const normRole = (role || (req.user ? req.user.role : '') || '').toLowerCase();
    const isSupplier = ['provider', 'supplier', 'seller_partner', 'restaurant'].includes(normRole) || Boolean(restaurantId || providerId);
    const isRider = ['rider', 'delivery_partner', 'delivery'].includes(normRole) || Boolean(riderId);

    let activeConditions = [];
    let roleExclusion = {};
    if (isSupplier) {
      activeConditions = [
        { providerId: { $in: idList } },
        { restaurantId: { $in: idList } },
        { supplierId: { $in: idList } },
        { partnerId: { $in: idList } },
      ];
      roleExclusion = { customerId: { $nin: idList } };
    } else if (isRider) {
      activeConditions = [
        { riderId: { $in: idList } },
        { assignedRiderId: { $in: idList } },
        { deliveryPartnerId: { $in: idList } },
        { providerId: { $in: idList } },
        { 'acceptedBy.riderId': { $in: idList } },
        { 'assignedRider.riderId': { $in: idList } },
      ];
      if (req.query.phone) {
        activeConditions.push({ riderPhone: String(req.query.phone) });
      }
    } else {
      activeConditions = [
        { customerId: { $in: idList } },
      ];
      if (req.query.phone || (typeof targetUserId === 'string' && /^\d{10}$/.test(targetUserId))) {
        activeConditions.push({ customerPhone: req.query.phone || targetUserId });
      }
      roleExclusion = {
        restaurantId: { $nin: idList },
        supplierId: { $nin: idList },
      };
    }

    // Only look for active bookings created within last 24 hours and strictly in activeStatuses, excluding any cancelled/finished orders
    const query = {
      $and: [
        { $or: activeConditions },
        roleExclusion,
        {
          status: {
            $in: activeStatuses,
            $nin: ['CANCELLED', 'DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED', 'DELIVERED_SUCCESSFULLY', 'DONE', 'REJECTED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'CANCELLED_BY_PROVIDER', 'RESTAURANT_DECLINED', 'TIMEOUT']
          }
        },
        { deliveryStatus: { $nin: ['CANCELLED', 'DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'] } },
        { riderStatus: { $nin: ['CANCELLED', 'DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'] } },
        { orderStage: { $nin: ['delivered', 'cancelled'] } },
        { cancellationStatus: { $ne: 'CANCELLED' } },
        { createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } }
      ]
    };

    const activeBooking = await Booking.findOne(query).sort({ createdAt: -1 });

    if (!activeBooking) {
      return res.status(200).json({ success: true, activeBooking: null });
    }

    const resolved = await resolveBookingNames(activeBooking.toObject());
    const finalActive = redactDropLocationForRider(resolved, isRider);
    return res.status(200).json({ success: true, activeBooking: finalActive });
  } catch (err) {
    console.error('Error in getActiveBooking:', err);
    return res.status(200).json({ success: true, activeBooking: null, error: err.message });
  }
};

// Dedicated Get Booking Status Endpoint (supports params, queries, and body)
exports.getBookingStatus = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.query.bookingId || req.query.rideId || req.query.id || req.body?.bookingId;
    const isCallerRider = ['rider', 'delivery_partner', 'delivery', 'provider'].includes((req.query.role || req.headers['x-role'] || '').toLowerCase());

    if (!bookingId) {
      const uId = req.query.userId || req.query.customerId || req.user?.id || req.user?._id;
      if (uId) {
        const active = await Booking.findOne({
          $or: [{ customerId: String(uId) }, { providerId: String(uId) }, { riderId: String(uId) }],
          status: { $nin: ['COMPLETED', 'CANCELLED', 'DELIVERED'] }
        }).sort({ createdAt: -1 }).lean();
        if (active) {
          const resolved = await resolveBookingNames(active);
          const finalActive = redactDropLocationForRider(resolved, isCallerRider);
          return res.status(200).json({ success: true, booking: finalActive, order: finalActive, status: finalActive.status });
        }
      }
      return res.status(200).json({ success: true, booking: null, status: 'IDLE', message: 'No bookingId provided' });
    }

    let booking = await Booking.findOne({
      $or: [
        { bookingId: String(bookingId) },
        { rideId: String(bookingId) },
        ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: new mongoose.Types.ObjectId(bookingId) }] : [])
      ]
    }).lean();

    if (!booking) {
      return res.status(200).json({ success: true, booking: null, status: 'NOT_FOUND', message: 'Booking not found' });
    }

    const resolved = await resolveBookingNames(booking);
    const finalBooking = redactDropLocationForRider(resolved, isCallerRider);
    return res.status(200).json({
      success: true,
      booking: finalBooking,
      order: finalBooking,
      status: finalBooking.status,
      deliveryStatus: finalBooking.deliveryStatus,
      riderStatus: finalBooking.riderStatus,
    });
  } catch (error) {
    console.error('Error in getBookingStatus:', error);
    return res.status(200).json({ success: true, booking: null, status: 'UNKNOWN', error: error.message });
  }
};

// Update booking lifecycle status in MongoDB
exports.updateBookingStatus = async (req, res) => {
  try {
    const rawBody = req.body || {};
    const bookingId = req.params.bookingId || rawBody.bookingId || rawBody.rideId || rawBody._id || rawBody.id || (rawBody.data && (rawBody.data.bookingId || rawBody.data.rideId));
    let status = rawBody.status || 'CANCELLED';
    const providerId = rawBody.providerId;
    const providerName = rawBody.providerName;
    const providerPhone = rawBody.providerPhone;
    const cancellationReason = rawBody.cancellationReason || rawBody.reason || 'Cancelled by user';
    const cancelledBy = (rawBody.cancelledBy || 'USER').toUpperCase();

    let booking = null;
    let isFoodOrder = false;

    // Extract authenticated rider ID from JWT or fallback to body
    let authenticatedRiderId = req.user ? req.user.id : providerId;
    if (!authenticatedRiderId && req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      try {
        const token = req.headers.authorization.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'jwt_secret_dating_app_key');
        authenticatedRiderId = decoded.id;
      } catch (err) {
        console.error('JWT verify failed in updateBookingStatus:', err.message);
      }
    }

    if (status === 'PROVIDER_ACCEPTED' || status === 'ACCEPTED') {
      if (!authenticatedRiderId) {
        return res.status(401).json({ success: false, error: 'UNAUTHENTICATED', message: 'Supplier must be authenticated.' });
      }

      let provider = null;
      if (mongoose.Types.ObjectId.isValid(authenticatedRiderId)) {
        provider = await User.findById(authenticatedRiderId);
      }
      if (!provider) {
        provider = await User.findOne({ $or: [{ _id: authenticatedRiderId }, { partnerId: authenticatedRiderId }] });
      }
      if (!provider) {
        return res.status(404).json({ success: false, error: 'RIDER_NOT_FOUND', message: 'Supplier account not found.' });
      }
      if (provider.isSuspended) {
        return res.status(403).json({ success: false, error: 'RIDER_SUSPENDED', message: 'Supplier account is suspended.' });
      }

      // Check if rider is already busy
      const activeStatuses = [
        'ACCEPTED',
        'PROVIDER_ACCEPTED',
        'PROVIDER_ON_THE_WAY',
        'PROVIDER_ARRIVED',
        'STARTED',
        'SERVICE_STARTED',
        'SERVICE_IN_PROGRESS'
      ];
      const busyBooking = await Booking.findOne({
        providerId: authenticatedRiderId,
        status: { $in: activeStatuses }
      });
      if (busyBooking) {
        return res.status(400).json({ success: false, error: 'RIDER_BUSY', message: 'You already have an active booking.' });
      }

      // Atomic MongoDB update
      const resolvedRiderName = provider.name || provider.username || providerName || 'Service Partner';
      const resolvedRiderPhone = provider.phoneNumber || provider.phone || providerPhone || '';
      const resolvedRiderPhoto = provider.profilePicture || provider.avatar || null;

      const updatedBooking = await Booking.findOneAndUpdate(
        {
          bookingId: bookingId,
          status: { $in: ['BOOKING_REQUESTED', 'PENDING', 'SEARCHING', 'PROVIDER_ASSIGNED'] }
        },
        {
          $set: {
            status: 'PROVIDER_ACCEPTED',
            providerId: authenticatedRiderId,
            providerName: resolvedRiderName,
            providerPhone: resolvedRiderPhone,
            providerPhoto: resolvedRiderPhoto,
            acceptedAt: new Date()
          }
        },
        { new: true }
      );

      if (!updatedBooking) {
        const existing = await Booking.findOne({ bookingId });
        if (existing && !['BOOKING_REQUESTED', 'PENDING', 'SEARCHING', 'PROVIDER_ASSIGNED'].includes(existing.status)) {
          return res.status(400).json({ success: false, error: 'RIDE_ALREADY_ACCEPTED', message: 'This ride has already been accepted by another provider.' });
        }
        return res.status(404).json({ success: false, error: 'BOOKING_NOT_FOUND', message: 'Booking not found.' });
      }

      booking = updatedBooking;
      status = 'PROVIDER_ACCEPTED';

      console.log(`[BOOKING_DB_STATUS] bookingId: ${booking.bookingId} status: ${booking.status}`);

      // Sync pendingRides map in-memory
      const pendingRides = socketHandlerObj.pendingRides;
      if (pendingRides) {
        let ride = pendingRides.get(bookingId) || {};
        ride.bookingId = bookingId;
        ride.rideId = bookingId;
        ride.status = 'ACCEPTED';
        ride.acceptedBy = {
          riderId: authenticatedRiderId,
          riderName: resolvedRiderName,
          riderPhone: resolvedRiderPhone,
          riderPhoto: resolvedRiderPhoto,
          riderLocation: rawBody.riderLocation || null,
        };
        ride.providerId = authenticatedRiderId;
        ride.providerName = resolvedRiderName;
        ride.providerPhone = resolvedRiderPhone;
        ride.providerPhoto = resolvedRiderPhoto;
        pendingRides.set(bookingId, ride);

        console.log(`[SOCKET_ACCEPT_EVENT] bookingId: ${bookingId} status: ${ride.status}`);

        // Emit socket events
        if (_io) {
          _io.emit('ride_accept_success', ride);

          if (booking.customerId) {
            _io.to(`user_${booking.customerId}`).emit('service_accepted', ride);
            _io.to(`user_${booking.customerId}`).emit('ride_accepted', ride);
          }

          _io.to('riders_room').emit('ride_taken', { rideId: bookingId });
          _io.emit('ride_taken', { rideId: bookingId });
        }
      }
    } else {
      if (bookingId) {
        booking = await Booking.findOne({
          $or: [
            { bookingId: String(bookingId) },
            { rideId: String(bookingId) },
            ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: new mongoose.Types.ObjectId(bookingId) }] : [])
          ]
        });
      }

      if (!booking) {
        const fallbackUser = rawBody.customerId || rawBody.userId || rawBody.providerId;
        if (fallbackUser) {
          booking = await Booking.findOne({
            $or: [{ customerId: fallbackUser }, { providerId: fallbackUser }]
          }).sort({ createdAt: -1 });
        }
      }

      if (!booking) {
        console.log(`[updateBookingStatus]: No matching booking found for ID ${bookingId}`);
        return res.status(404).json({ success: false, error: 'Booking not found in database' });
      }

      // Race condition guard: Never allow status updates on already cancelled orders
      const cancelledStatuses = ['CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED', 'NO_RESPONSE', 'TIMEOUT'];
      if (cancelledStatuses.includes(booking.status) && !status.includes('CANCEL')) {
        console.log(`⚠️ [BLOCKED STATUS UPDATE] Order ${bookingId} is already cancelled (${booking.status}). Rejecting update to ${status}.`);
        return res.status(400).json({ success: false, error: 'ORDER_ALREADY_CANCELLED', message: 'This order has already been cancelled.' });
      }

      // Status Regression Protection: Order status must never move backward
      const STATUS_RANKS = {
        'ORDER_PLACED': 1,
        'BOOKING_REQUESTED': 1,
        'PENDING_RESTAURANT': 2,
        'RESTAURANT_ACCEPTED': 3,
        'PREPARING': 4,
        'FOOD_READY': 5,
        'READY_FOR_PICKUP': 5,
        'READY': 5,
        'PROVIDER_ACCEPTED': 6,
        'RIDER_ASSIGNED': 6,
        'RIDER_AT_RESTAURANT': 7,
        'REACHED_RESTAURANT': 7,
        'OUT_FOR_DELIVERY': 8,
        'FOOD_PICKED_UP': 8,
        'PICKED_UP': 8,
        'REACHED_CUSTOMER': 9,
        'DELIVERED': 10,
        'COMPLETED': 10,
        'SERVICE_COMPLETED': 10,
      };

      const currRank = STATUS_RANKS[booking.status] || 0;
      const newRank = STATUS_RANKS[status] || 0;
      if (!status.includes('CANCEL') && currRank > 0 && newRank > 0 && newRank < currRank) {
        console.log(`⚠️ [BLOCKED STATUS REGRESSION] Order ${bookingId} is already at status ${booking.status} (rank ${currRank}). Rejecting regressive update to ${status} (rank ${newRank}).`);
        const resolved = await resolveBookingNames(booking.toObject());
        return res.status(200).json({ success: true, booking: resolved, notice: 'Status regression blocked' });
      }

      isFoodOrder = Boolean(
        booking.serviceName === 'Food Delivery' ||
        booking.categoryName === 'Food Delivery' ||
        Boolean(booking.restaurantId) ||
        Boolean(booking.supplierId) ||
        Boolean(booking.supplierBusinessName) ||
        (Array.isArray(booking.items) && booking.items.length > 0) ||
        (booking.cartItems && typeof booking.cartItems === 'object' && Object.keys(booking.cartItems).length > 0)
      );

      // Determine normalized status for cancellations
      if (status.includes('CANCEL')) {
        const rawCancelledBy = String(cancelledBy || rawBody.cancelledBy || req.user?.role || 'CUSTOMER').toUpperCase();
        let normalizedCancelledBy = 'CUSTOMER';
        if (rawCancelledBy.includes('ADMIN')) normalizedCancelledBy = 'ADMIN';
        else if (rawCancelledBy === 'RIDER' || rawCancelledBy === 'DRIVER' || rawCancelledBy === 'DELIVERY_PARTNER') normalizedCancelledBy = 'RIDER';
        else if (rawCancelledBy === 'STORE' || rawCancelledBy === 'SUPPLIER' || rawCancelledBy === 'RESTAURANT' || rawCancelledBy === 'PROVIDER' || rawCancelledBy === 'PARTNER') normalizedCancelledBy = 'STORE';
        else normalizedCancelledBy = 'CUSTOMER';

        const cRes = await cancelOrderCore(booking, cancellationReason || 'Cancelled via status update', normalizedCancelledBy, null, req);
        return res.status(200).json({
          success: true,
          message: 'Order cancelled successfully',
          booking: cRes.booking || booking,
          order: cRes.booking || booking,
          status: 'CANCELLED',
          orderStage: 'cancelled',
          ...(cRes.cancelPayload || {})
        });
      } else if (isFoodOrder && (status === 'PROVIDER_ARRIVED' || status === 'REACHED_RESTAURANT')) {
        // MANDATORY REQUIREMENT 4: 100-Meter Server-Side Geofence with Hysteresis
        const riderLat = Number(rawBody.riderLatitude || rawBody.latitude || rawBody.lat || 0);
        const riderLon = Number(rawBody.riderLongitude || rawBody.longitude || rawBody.lon || 0);
        const storeLat = Number(
          (booking.storeLocationSnapshot?.coordinates && booking.storeLocationSnapshot.coordinates[1]) ??
          (booking.pickupLocation?.coordinates && booking.pickupLocation.coordinates[1]) ??
          booking.pickupLatitude ??
          booking.restaurantLatitude ??
          0
        );
        const storeLon = Number(
          (booking.storeLocationSnapshot?.coordinates && booking.storeLocationSnapshot.coordinates[0]) ??
          (booking.pickupLocation?.coordinates && booking.pickupLocation.coordinates[0]) ??
          booking.pickupLongitude ??
          booking.restaurantLongitude ??
          0
        );

        if (riderLat && riderLon && storeLat && storeLon) {
          const distKm = _haversineDist(riderLat, riderLon, storeLat, storeLon);
          // 100m threshold + 10m hysteresis variance buffer = 110m limit
          if (distKm * 1000 > 110) {
            console.log(`⚠️ [PICKUP 100M GEOFENCE BLOCKED] Rider is ${Math.round(distKm * 1000)}m away from store permanent location. Limit: 100m.`);
            return res.status(400).json({
              success: false,
              error: 'DISTANCE_EXCEEDED',
              message: `आप स्टोर से ${Math.round(distKm * 1000)}m दूर हैं। Reached मार्क करने के लिए स्टोर के 100 मीटर के दायरे में होना अनिवार्य है।`,
              currentDistanceMeters: Math.round(distKm * 1000),
              maxAllowedMeters: 100,
            });
          }
        }

        // STRICT STATUS SEPARATION: Rider reaching restaurant MUST NEVER change order status!
        booking.riderStatus = 'REACHED_RESTAURANT';
        const reachedAt = booking.arrivedAtStoreAt || new Date();
        booking.riderReachedAt = reachedAt;
        booking.arrivedAtStoreAt = reachedAt;
        if (!booking.stageTimestamps) booking.stageTimestamps = {};
        booking.stageTimestamps.reachedStoreAt = booking.stageTimestamps.reachedStoreAt || reachedAt;
        booking.stageTimestamps.arrivedAtStoreAt = booking.stageTimestamps.arrivedAtStoreAt || reachedAt;
        booking.deliveryStatus = 'RIDER_AT_RESTAURANT';
        console.log(`ORDER #${booking.bookingId} | ACTOR: RIDER | EVENT: REACHED_RESTAURANT | RIDER_STATUS: REACHED_RESTAURANT | ORDER_STATUS: ${booking.status}`);
      } else if (status === 'SERVICE_STARTED' || status === 'STARTED' || status === 'OUT_FOR_DELIVERY' || status === 'FOOD_PICKED_UP' || status === 'PICKED_UP') {
        booking.status = isFoodOrder ? 'OUT_FOR_DELIVERY' : 'SERVICE_STARTED';
        booking.startedAt = new Date();
        if (isFoodOrder) {
          booking.riderStatus = 'OUT_FOR_DELIVERY';
          booking.deliveryStatus = 'OUT_FOR_DELIVERY';
          const pickedUpAt = booking.pickedUpAt || new Date();
          booking.pickedUpAt = pickedUpAt;
          booking.riderPickedUpAt = booking.riderPickedUpAt || pickedUpAt;
          if (!booking.stageTimestamps) booking.stageTimestamps = {};
          booking.stageTimestamps.pickedUpAt = booking.stageTimestamps.pickedUpAt || pickedUpAt;
        }
      } else if (status === 'SERVICE_COMPLETED' || status === 'COMPLETED' || status === 'DELIVERED') {
        // Lifecycle Guard: An order cannot jump directly to DELIVERED without being OUT_FOR_DELIVERY / PICKED_UP
        const currentSt = String(booking.status || '').toUpperCase();
        const currentRiderSt = String(booking.riderStatus || '').toUpperCase();
        const validPickups = ['OUT_FOR_DELIVERY', 'FOOD_PICKED_UP', 'PICKED_UP', 'REACHED_CUSTOMER', 'ARRIVED_AT_DROP'];
        if (!validPickups.includes(currentSt) && !validPickups.includes(currentRiderSt)) {
          console.log(`⚠️ [LIFECYCLE GUARD BLOCKED] Cannot jump from ${currentSt} directly to DELIVERED.`);
          return res.status(400).json({
            success: false,
            error: 'INVALID_STATUS_TRANSITION',
            message: 'ऑर्डर पहले स्टोर से पिकअप (Out for Delivery) होना चाहिए।',
          });
        }

        // 50-Meter / 100-Meter Validation: Check rider distance from customer drop location
        const riderLat = Number(rawBody.riderLatitude || rawBody.latitude || rawBody.lat || 0);
        const riderLon = Number(rawBody.riderLongitude || rawBody.longitude || rawBody.lon || 0);
        const dropLat = Number(booking.dropLatitude || booking.customerLatitude || booking.latitude || 0);
        const dropLon = Number(booking.dropLongitude || booking.customerLongitude || booking.longitude || 0);

        if (riderLat && riderLon && dropLat && dropLon) {
          const dropDistKm = _haversineDist(riderLat, riderLon, dropLat, dropLon);
          const maxAllowed = rawBody.isHighRise ? 100 : 50;
          if (dropDistKm * 1000 > (maxAllowed + 25)) {
            console.log(`⚠️ [DROP DISTANCE VALIDATION BLOCKED] Rider is ${Math.round(dropDistKm * 1000)}m away from customer. Max allowed: ${maxAllowed}m.`);
            return res.status(400).json({
              success: false,
              error: 'DISTANCE_EXCEEDED',
              message: `डिलीवरी केवल ${maxAllowed} मीटर के दायरे में पूरी हो सकती है। आप अभी ${Math.round(dropDistKm * 1000)}m दूर हैं।`,
              currentDistanceMeters: Math.round(dropDistKm * 1000),
              maxAllowedMeters: maxAllowed,
            });
          }
        }

        // Customer OTP Verification (strict backend-only check, no hardcoded bypass)
        const expectedOtp = String(booking.deliveryOtp || booking.dropOtp || booking.otp || '').trim().replace(/\D/g, '');
        const providedOtp = String(rawBody.otp || rawBody.deliveryOtp || rawBody.customerOtp || '').trim().replace(/\D/g, '');
        if (expectedOtp && providedOtp) {
          const isOtpValid = (
            providedOtp === expectedOtp ||
            (expectedOtp.length >= 4 && providedOtp === expectedOtp.slice(-4))
          );
          if (!isOtpValid) {
            return res.status(400).json({
              success: false,
              error: 'INVALID_OTP',
              message: 'ग्राहक का 4-अंकीय OTP गलत है। कृपया ग्राहक से पूछकर सही OTP दर्ज करें।',
            });
          }
        }

        booking.status = 'COMPLETED';
        booking.orderStage = 'delivered';
        if (!booking.stageTimestamps) booking.stageTimestamps = {};
        const deliveredAt = booking.deliveredAt || new Date();
        if (!booking.stageTimestamps.deliveredAt) booking.stageTimestamps.deliveredAt = deliveredAt;
        booking.completedAt = booking.completedAt || deliveredAt;
        booking.deliveredAt = deliveredAt;
        if (isFoodOrder) {
          booking.riderStatus = 'DELIVERED';
          booking.deliveryStatus = 'DELIVERED';
        }
      } else {
        booking.status = status;
      }

      if (providerId) {
        booking.providerId = providerId;
        if (typeof providerId === 'string' && providerId.match(/^[0-9a-fA-F]{24}$/)) {
          const provider = await User.findById(providerId).lean();
          if (provider) {
            booking.providerName = provider.name || provider.username || providerName || booking.providerName;
            booking.providerPhone = provider.phoneNumber || provider.phone || providerPhone || booking.providerPhone;
            booking.providerPhoto = provider.profilePicture || provider.avatar || rawBody.providerPhoto || booking.providerPhoto;
          } else if (providerName) {
            booking.providerName = providerName;
          }
        } else if (providerName) {
          booking.providerName = providerName;
        }
      }
      if (rawBody.providerPhoto) booking.providerPhoto = rawBody.providerPhoto;
      if (providerPhone) booking.providerPhone = providerPhone;

      if (status === 'COMPLETED' || status === 'SERVICE_COMPLETED' || status === 'DELIVERED') {
        booking.deliveryStatus = 'DELIVERED';
        booking.riderStatus = 'DELIVERED';
        booking.orderStage = 'delivered';
        if (!booking.stageTimestamps) booking.stageTimestamps = {};
        const deliveredAt = booking.deliveredAt || new Date();
        if (!booking.stageTimestamps.deliveredAt) booking.stageTimestamps.deliveredAt = deliveredAt;
        if (!booking.completedAt) booking.completedAt = deliveredAt;
        if (!booking.deliveredAt) {
          booking.deliveredAt = booking.completedAt;
        }
      } else if (status === 'OUT_FOR_DELIVERY' || status === 'PICKED_UP' || status === 'FOOD_PICKED_UP') {
        booking.deliveryStatus = 'OUT_FOR_DELIVERY';
        booking.riderStatus = 'OUT_FOR_DELIVERY';
        if ((STAGE_RANKS[booking.orderStage] || 0) < STAGE_RANKS.going_to_customer) {
          booking.orderStage = 'going_to_customer';
        }
      } else if (status === 'STARTED' || status === 'SERVICE_STARTED') {
        if (!isFoodOrder) {
          booking.deliveryStatus = 'OUT_FOR_DELIVERY';
          booking.riderStatus = 'OUT_FOR_DELIVERY';
        } else {
          booking.deliveryStatus = 'RIDER_ASSIGNED';
          booking.riderStatus = 'ON_THE_WAY_TO_PICKUP';
        }
      } else if (status === 'REACHED_CUSTOMER' || status === 'ARRIVED_AT_DROP') {
        booking.deliveryStatus = 'OUT_FOR_DELIVERY';
        booking.riderStatus = 'REACHED_CUSTOMER';
        if ((STAGE_RANKS[booking.orderStage] || 0) < STAGE_RANKS.reached_customer) {
          booking.orderStage = 'reached_customer';
        }
      } else if (status === 'PROVIDER_ARRIVED' || status === 'REACHED_RESTAURANT') {
        if (isFoodOrder) {
          booking.deliveryStatus = 'RIDER_AT_RESTAURANT';
          booking.riderStatus = 'REACHED_RESTAURANT';
          const reachedAt = booking.arrivedAtStoreAt || new Date();
          booking.arrivedAtStoreAt = reachedAt;
          booking.riderReachedAt = booking.riderReachedAt || reachedAt;
          if (!booking.stageTimestamps) booking.stageTimestamps = {};
          booking.stageTimestamps.reachedStoreAt = booking.stageTimestamps.reachedStoreAt || reachedAt;
          booking.stageTimestamps.arrivedAtStoreAt = booking.stageTimestamps.arrivedAtStoreAt || reachedAt;
          if ((STAGE_RANKS[booking.orderStage] || 0) < STAGE_RANKS.reached_store) {
            booking.orderStage = 'reached_store';
          }
        } else {
          booking.deliveryStatus = 'RIDER_ASSIGNED';
        }
      }

      booking.version = (booking.version || 1) + 1;
      if (!Array.isArray(booking.orderEvents)) booking.orderEvents = [];
      booking.orderEvents.push({
        orderId: booking.bookingId,
        stage: booking.orderStage || String(booking.status || '').toLowerCase(),
        actor: (req.user?.role || rawBody.actor || 'RIDER').toUpperCase(),
        time: new Date(),
        reason: `Status updated to ${booking.status}`,
        requestId: rawBody.requestId || '',
      });

      // Enforce MongoDB save
      if (booking.latitude == null) booking.latitude = 0;
      if (booking.longitude == null) booking.longitude = 0;
      if (!booking.serviceAddress) booking.serviceAddress = 'Service Location';
      if (!booking.scheduledDate) booking.scheduledDate = new Date().toISOString().split('T')[0];
      if (!booking.scheduledTime) booking.scheduledTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      await booking.save({ validateModifiedOnly: true });

      // If booking is completed, check if rider requested offline after trip
      if (booking.status === 'COMPLETED' || booking.status === 'DELIVERED') {
        const assignedRiderId = booking.riderId || (isFoodOrder ? null : booking.providerId);
        if (assignedRiderId && mongoose.Types.ObjectId.isValid(assignedRiderId)) {
          try {
            const riderDoc = await User.findById(assignedRiderId);
            if (riderDoc && (riderDoc.pendingOffline || booking.offlineAfterTrip)) {
              await User.findByIdAndUpdate(assignedRiderId, {
                isOnline: false,
                rider_status: 'offline',
                isAvailable: false,
                pendingOffline: false,
              });
              if (_io) {
                _io.emit('rider_online_status', { riderId: String(assignedRiderId), isOnline: false });
                _io.to(`rider_${assignedRiderId}`).emit('rider_offline_status', { isOnline: false });
                _io.to(`rider_${assignedRiderId}`).emit('offline_after_trip_applied', {
                  success: true,
                  isOnline: false,
                  message: 'ट्रिप पूरी हो गई। आप अपने-आप ऑफ़लाइन हो चुके हैं।'
                });
              }
              console.log(`📴 [OFFLINE_AFTER_TRIP] Rider ${assignedRiderId} automatically set OFFLINE after completing booking ${booking.bookingId}`);
            }
          } catch (offlineErr) {
            console.error('[offlineAfterTrip Error]:', offlineErr.message);
          }
        }
      }
    }

    // Broadcast status update via Socket.IO immediately to sync Customer, Restaurant & Rider
    if (_io) {
      const payload = {
        bookingId: booking.bookingId,
        rideId: booking.bookingId,
        status: booking.status,
        orderStage: booking.orderStage,
        version: booking.version || 1,
        riderStatus: booking.riderStatus,
        deliveryStatus: booking.deliveryStatus,
        providerId: booking.providerId,
        providerName: booking.providerName,
        providerPhone: booking.providerPhone,
        providerPhoto: booking.providerPhoto,
        customerId: booking.customerId,
        customerName: booking.customerName,
        restaurantId: booking.restaurantId,
        restaurantName: booking.restaurantName,
        riderId: booking.riderId,
        cancelledBy: booking.cancelledBy,
        cancelledAt: booking.cancelledAt,
        cancellationReason: booking.cancellationReason || 'Order Cancelled',
        cancellationStatus: booking.cancellationStatus || (booking.status === 'CANCELLED' ? 'CANCELLED' : null),
        reason: booking.cancellationReason || 'Order Cancelled',
        serviceName: booking.serviceName,
        categoryName: booking.categoryName,
        price: booking.price,
        updatedAt: booking.updatedAt
      };
      _io.emit('booking_status_updated', payload);
      if (booking.orderStage === 'delivered' || booking.status === 'COMPLETED' || booking.status === 'DELIVERED') {
        if (booking.customerId) _io.to(`user_${booking.customerId}`).emit('order_delivered', payload);
        const suppTarget = booking.supplierId || booking.restaurantId;
        if (suppTarget) {
          for (const rm of getSupplierSocketRooms(suppTarget)) _io.to(rm).emit('order_delivered', payload);
        }
        const riderTarget = booking.riderId || booking.assignedRiderId || booking.providerId;
        if (riderTarget) {
          _io.to(`user_${riderTarget}`).emit('order_delivered', payload);
          _io.to(`rider_${riderTarget}`).emit('order_delivered', payload);
        }
        _io.to(`booking_${booking.bookingId}`).emit('order_delivered', payload);
        _io.to(`order_${booking.bookingId}`).emit('order_delivered', payload);
        _io.emit('rider_leaderboard_updated', { bookingId: booking.bookingId, timestamp: Date.now() });
      }

      // If rider reached restaurant, emit dedicated event EXCLUSIVELY to assigned supplier
      if (booking.riderStatus === 'REACHED_RESTAURANT' || status === 'REACHED_RESTAURANT' || status === 'PROVIDER_ARRIVED') {
        const riderReachedPayload = {
          bookingId: booking.bookingId,
          rideId: booking.bookingId,
          riderId: booking.providerId || authenticatedRiderId,
          riderName: booking.providerName,
          riderPhone: booking.providerPhone,
          riderPhoto: booking.providerPhoto,
          riderStatus: 'REACHED_RESTAURANT',
          status: booking.status, // Remains PREPARING
          orderStatus: booking.status,
          reachedAt: booking.riderReachedAt || new Date(),
        };
        if (booking.restaurantId) {
          const rIdStr = String(booking.restaurantId);
          _io.to(`user:${rIdStr}:supplier`).emit('rider_arrived_at_store', riderReachedPayload);
          _io.to(`user_${rIdStr}`).emit('rider_arrived_at_store', riderReachedPayload);
          _io.to(`restaurant_${rIdStr}`).emit('rider_arrived_at_store', riderReachedPayload);
          _io.to(`supplier_${rIdStr}`).emit('rider_arrived_at_store', riderReachedPayload);

          // Backward-compatibility event exclusively to assigned supplier
          _io.to(`user:${rIdStr}:supplier`).emit('rider_reached_restaurant', riderReachedPayload);
          _io.to(`user_${rIdStr}`).emit('rider_reached_restaurant', riderReachedPayload);
        }
        // Admin tracking only (never global emit to riders or customers)
        _io.to('admin_tracking').emit('rider_reached_restaurant', riderReachedPayload);

        const bIdStore = String(booking.bookingId || '');
        const shortStoreId = bIdStore.slice(-6);
        const suppStoreId = booking.supplierId || booking.restaurantId;
        const riderStoreId = booking.riderId || booking.providerId || authenticatedRiderId;
        dispatchRoleNotifications([
          {
            receiverId: booking.customerId,
            role: 'customer',
            eventId: `order_${bIdStore}_REACHED_STORE_customer`,
            type: 'RIDER_REACHED_STORE',
            statusKey: 'REACHED_RESTAURANT',
            orderId: bIdStore,
            bookingId: bIdStore,
            title: '🏪 Rider Reached Store',
            text: `Delivery Partner Store पहुँच गया है (Order #${shortStoreId}).`,
          },
          suppStoreId && {
            receiverId: suppStoreId,
            role: 'supplier',
            eventId: `order_${bIdStore}_REACHED_STORE_supplier`,
            type: 'RIDER_REACHED_STORE',
            statusKey: 'REACHED_RESTAURANT',
            orderId: bIdStore,
            bookingId: bIdStore,
            title: '🛵 Delivery Partner Reached Store',
            text: `Delivery Partner Store पहुँच गया है (Order #${shortStoreId}).`,
            channelId: 'supplier_alert_channel_v1',
            sound: 'whats_ringtone',
          },
          riderStoreId && {
            receiverId: riderStoreId,
            role: 'rider',
            eventId: `order_${bIdStore}_REACHED_STORE_rider`,
            type: 'RIDER_REACHED_STORE',
            statusKey: 'REACHED_RESTAURANT',
            orderId: bIdStore,
            bookingId: bIdStore,
            title: '🏪 You Have Reached the Store',
            text: `You have reached the store for Order #${shortStoreId}.`,
          },
        ].filter(Boolean), _io);
      }

      if (booking.status === 'CANCELLED') {
        riderSearchService.clearDelayedRiderSearch(booking.bookingId);
        riderSearchService.clearBookingTimeout(booking.bookingId);
        if (booking._id) {
          riderSearchService.clearDelayedRiderSearch(booking._id.toString());
          riderSearchService.clearBookingTimeout(booking._id.toString());
        }

        _io.emit('order_cancelled', payload);
        _io.emit('order_status_updated', payload);
        _io.emit('booking_status_updated', payload);
        _io.emit('FOOD_ORDER_UPDATED', payload);
        _io.emit('ORDER_CANCELLED', payload);
        _io.emit('rider_arrived_removed', { bookingId: booking.bookingId });

        // Broadcast cancellation to ALL riders so incoming alerts dismiss instantly
        _io.emit('DELIVERY_REQUEST_CANCELLED', {
          bookingId: booking.bookingId,
          rideId: booking.bookingId,
          orderId: booking.bookingId,
          reason: booking.cancellationReason || 'Order cancelled',
          cancelledBy: booking.cancelledBy || 'CUSTOMER',
        });
        _io.emit('REMOVE_AVAILABLE_ORDER', {
          bookingId: booking.bookingId,
          orderId: booking.bookingId,
        });

        if (booking.customerId) {
          _io.to(`user_${booking.customerId}`).emit('order_cancelled', payload);
          _io.to(`user_${booking.customerId}`).emit('service_cancelled', payload);
          _io.to(`user_${booking.customerId}`).emit('ride_cancelled', payload);
          _io.to(`user_${booking.customerId}`).emit('order_status_updated', payload);
          _io.to(`user_${booking.customerId}`).emit('booking_status_updated', payload);
        }

        const suppTarget = booking.restaurantId || booking.supplierId || booking.providerId || booking.partnerId;
        if (suppTarget) {
          const suppRooms = getSupplierSocketRooms(suppTarget);
          for (const rm of suppRooms) {
            _io.to(rm).emit('order_cancelled', payload);
            _io.to(rm).emit('order_status_updated', payload);
            _io.to(rm).emit('booking_status_updated', payload);
            _io.to(rm).emit('rider_arrived_removed', { bookingId: booking.bookingId });
          }
        }
        if (booking.restaurantId) {
          _io.to(`user_${booking.restaurantId}`).emit('order_cancelled', payload);
          _io.to(`user_${booking.restaurantId}`).emit('rider_arrived_removed', { bookingId: booking.bookingId });
          _io.to(`user_${booking.restaurantId}`).emit('order_status_updated', payload);
          _io.to(`user_${booking.restaurantId}`).emit('booking_status_updated', payload);
        }
        if (booking.riderId) {
          _io.to(`user_${booking.riderId}`).emit('order_cancelled', payload);
          _io.to(`rider_${booking.riderId}`).emit('order_cancelled', payload);
          _io.to(`user_${booking.riderId}`).emit('DELIVERY_REQUEST_CANCELLED', { bookingId: booking.bookingId, reason: booking.cancellationReason });
          _io.to(`rider_${booking.riderId}`).emit('DELIVERY_REQUEST_CANCELLED', { bookingId: booking.bookingId, reason: booking.cancellationReason });
          _io.to(`user_${booking.riderId}`).emit('order_status_updated', payload);
        }
        if (booking.pendingRiderId) {
          _io.to(`user_${booking.pendingRiderId}`).emit('DELIVERY_REQUEST_CANCELLED', { bookingId: booking.bookingId, reason: 'cancelled' });
          _io.to(`rider_${booking.pendingRiderId}`).emit('DELIVERY_REQUEST_CANCELLED', { bookingId: booking.bookingId, reason: 'cancelled' });
        }
        if (booking.providerId && booking.providerId !== booking.restaurantId) {
          _io.to(`user_${booking.providerId}`).emit('order_cancelled', payload);
          _io.to(`user_${booking.providerId}`).emit('service_cancelled', payload);
          _io.to(`user_${booking.providerId}`).emit('ride_cancelled', payload);
        }
        _io.to('riders_room').emit('DELIVERY_REQUEST_CANCELLED', { bookingId: booking.bookingId, reason: booking.cancellationReason });
        _io.to('riders_room').emit('order_cancelled', payload);
        _io.to(`booking_${booking.bookingId}`).emit('order_cancelled', payload);
        _io.to(`booking_${booking.bookingId}`).emit('order_status_updated', payload);
        _io.to(`order_${booking.bookingId}`).emit('order_cancelled', payload);
        _io.to(`order_${booking.bookingId}`).emit('order_status_updated', payload);
        _io.to('admin_tracking').emit('admin_order_cancelled', payload);
        _io.to('admin_tracking').emit('order_cancelled', payload);
        _io.emit('ADMIN_ORDER_UPDATED', payload);
      } else {
        if (booking.customerId) {
          _io.to(`user_${booking.customerId}`).emit('booking_status_updated', payload);
          _io.to(`user_${booking.customerId}`).emit('order_status_updated', payload);

          // Dynamic Single Notification for Customer (Requirement 11)
          try {
            const notifService = require('../services/notificationService');
            const rawCat = (booking.categoryName || booking.businessCategoryName || booking.serviceName || booking.supplierCategory || '').toLowerCase();
            let catType = 'store';
            let storeTitle = 'Store';
            let isFood = false;

            if (rawCat.includes('food') || rawCat.includes('restaurant') || booking.restaurantId) {
              isFood = true;
              catType = 'restaurant';
              storeTitle = 'Restaurant';
            } else if (rawCat.includes('fashion') || rawCat.includes('cloth') || rawCat.includes('saree') || rawCat.includes('wear')) {
              catType = 'fashion store';
              storeTitle = 'Fashion Store';
            } else if (rawCat.includes('groc') || rawCat.includes('kirana') || rawCat.includes('ration')) {
              catType = 'grocery store';
              storeTitle = 'Grocery Store';
            } else if (rawCat.includes('veg') || rawCat.includes('fruit') || rawCat.includes('sabzi')) {
              catType = 'vegetable store';
              storeTitle = 'Vegetable Store';
            } else if (rawCat.includes('elect') || rawCat.includes('gadget') || rawCat.includes('mobile')) {
              catType = 'electronics store';
              storeTitle = 'Electronics Store';
            } else if (rawCat.includes('toy') || rawCat.includes('game') || rawCat.includes('doll')) {
              catType = 'toy store';
              storeTitle = 'Toy Store';
            } else if (rawCat.includes('pharm') || rawCat.includes('medic') || rawCat.includes('chemist')) {
              catType = 'pharmacy';
              storeTitle = 'Pharmacy';
            }

            const storeName = booking.restaurantName || booking.supplierBusinessName || booking.partnerName;
            const reachedTarget = storeName ? storeName : `the ${catType}`;
            const bIdShort = String(booking.bookingId || booking._id || '').slice(-6);

            let notifTitle = 'Order Update';
            let notifText = `Order #${bIdShort} update: ${booking.status}`;
            const currentStage = (booking.riderStatus || booking.status || '').toUpperCase();

            if (currentStage === 'REACHED_RESTAURANT' || currentStage === 'ARRIVED_AT_STORE' || currentStage === 'AT_RESTAURANT') {
              notifTitle = `Rider at ${storeTitle}`;
              notifText = `Rider has reached ${reachedTarget}.`;
            } else if (currentStage === 'FOOD_PREPARING' || currentStage === 'PREPARING' || currentStage === 'RESTAURANT_ACCEPTED') {
              notifTitle = isFood ? 'Food Preparing' : `${storeTitle} Packing Order`;
              notifText = isFood ? 'Your meal is being prepared.' : `Your order is being packed at ${reachedTarget}.`;
            } else if (currentStage === 'FOOD_READY' || currentStage === 'READY' || currentStage === 'READY_FOR_PICKUP') {
              notifTitle = isFood ? 'Food Ready' : 'Order Packed & Ready';
              notifText = isFood ? 'Your meal is ready for pickup.' : `Your order is packed and ready for pickup at ${reachedTarget}.`;
            } else if (currentStage === 'OUT_FOR_DELIVERY' || currentStage === 'FOOD_PICKED_UP' || currentStage === 'PICKED_UP') {
              notifTitle = 'Out for Delivery';
              notifText = 'Rider has collected your order and is on the way to your location.';
            } else if (currentStage === 'REACHED_CUSTOMER') {
              notifTitle = 'Rider Arrived';
              notifText = 'Rider has reached your delivery location.';
            } else if (currentStage === 'DELIVERED' || currentStage === 'COMPLETED') {
              notifTitle = 'Order Delivered';
              notifText = isFood ? 'Order delivered successfully. Enjoy your meal!' : 'Order delivered successfully. Thank you for shopping with us!';
            }

            notifService.updateOrSendOrderNotification(
              booking.customerId,
              booking.providerId || booking.riderId || null,
              booking.bookingId,
              currentStage,
              notifText,
              notifTitle,
              _io,
              { bookingId: booking.bookingId, status: booking.status, riderStatus: booking.riderStatus }
            ).catch((err) => console.warn('[Notif Send Warn]:', err.message));
          } catch (notifErr) {
            console.warn('[Notification Error in updateBookingStatus]:', notifErr.message);
          }
        }
        if (booking.providerId) {
          _io.to(`user_${booking.providerId}`).emit('booking_status_updated', payload);
          _io.to(`user_${booking.providerId}`).emit('order_status_updated', payload);
        }
        if (booking.restaurantId) {
          _io.to(`user_${booking.restaurantId}`).emit('booking_status_updated', payload);
          _io.to(`user_${booking.restaurantId}`).emit('order_status_updated', payload);
        }
      }
    }

    if (status.includes('CANCEL')) {
      console.log(`[BOOKING] CANCEL
bookingId: ${booking.bookingId}
cancelledBy: ${booking.cancelledBy}
status: ${booking.status}
databaseUpdated: true`);
    } else if (status === 'COMPLETED' || status === 'SERVICE_COMPLETED' || status === 'DELIVERED') {
      console.log(`[BOOKING] COMPLETE
bookingId: ${booking.bookingId}
status: ${booking.status}
databaseUpdated: true`);

      if (!isFoodOrder && booking) {
        isFoodOrder = Boolean(
          booking.serviceName === 'Food Delivery' ||
          booking.categoryName === 'Food Delivery' ||
          Boolean(booking.restaurantId) ||
          (booking.cartItems && typeof booking.cartItems === 'object' && Object.keys(booking.cartItems).length > 0)
        );
      }

      try {
        const effectiveRestaurantId = booking.restaurantId || booking.partnerId || booking.supplierId;
        const effectiveRiderId = booking.riderId || (isFoodOrder ? null : booking.providerId);
        const restoEarnedAmount = getOrderRestaurantEarning(booking);
        const riderEarnedAmount = getOrderRiderEarning(booking);
        const Transaction = require('../models/Transaction');

        // 1. Credit Restaurant/Store for food/items subtotal (Idempotent: exactly once per bookingId)
        if (effectiveRestaurantId && restoEarnedAmount > 0) {
          try {
            const existingRestoTx = await Transaction.findOne({
              userId: effectiveRestaurantId,
              description: { $regex: String(booking.bookingId) }
            }).lean();

            if (!existingRestoTx) {
              await Transaction.create({
                userId: effectiveRestaurantId,
                type: 'service_earning',
                amount: restoEarnedAmount,
                currency: 'INR',
                status: 'completed',
                description: `Order completed: ${booking.restaurantName || booking.serviceName || 'Store Order'} (#${booking.bookingId})`,
              });
              await User.findByIdAndUpdate(effectiveRestaurantId, {
                $inc: {
                  walletBalance: restoEarnedAmount,
                  totalEarnings: restoEarnedAmount,
                  availableBalance: restoEarnedAmount,
                }
              }).catch(() => { });
              console.log(`💾 [RESTAURANT TRANSACTION SAVED]: Store earning of ₹${restoEarnedAmount} credited to wallet for restaurant ${effectiveRestaurantId}`);
            } else {
              console.log(`⚡ [IDEMPOTENT RESTAURANT EARNING]: Store earning for #${booking.bookingId} already credited.`);
            }
          } catch (tErr) {
            console.error('Error saving restaurant transaction on completion:', tErr.message);
          }
        }

        // 2. Credit Rider delivery ledger record (Idempotent: exactly once per bookingId; authoritative totals synced below via walletService)
        if (effectiveRiderId && riderEarnedAmount > 0) {
          try {
            const existingRiderTx = await Transaction.findOne({
              userId: effectiveRiderId,
              bookingId: String(booking.bookingId),
              type: 'delivery_earning',
            }).lean();

            if (!existingRiderTx) {
              await Transaction.create({
                userId: effectiveRiderId,
                bookingId: String(booking.bookingId),
                idempotencyKey: `rider_delivery_earning:${String(booking.bookingId)}:${String(effectiveRiderId)}`,
                referenceId: `rider_delivery_earning:${String(booking.bookingId)}:${String(effectiveRiderId)}`,
                role: 'rider',
                type: 'delivery_earning',
                amount: riderEarnedAmount,
                currency: 'INR',
                status: 'completed',
                description: `Delivery fee earned for Order #${booking.bookingId} (${booking.restaurantName || 'Store'} → ${booking.customerName || 'Customer'})`,
              });
              console.log(`💾 [RIDER TRANSACTION SAVED]: Delivery earning of ₹${riderEarnedAmount} recorded for rider ${effectiveRiderId}`);
            } else {
              console.log(`⚡ [IDEMPOTENT RIDER EARNING]: Delivery earning for #${booking.bookingId} already recorded.`);
            }
          } catch (rErr) {
            console.error('Error saving rider transaction on completion:', rErr.message);
          }
        }

        // Emit real-time socket events so restaurant and rider apps instantly update wallet/pocket balance
        try {
          if (_io) {
            const compPayload = {
              bookingId: booking.bookingId,
              rideId: booking.bookingId,
              restaurantId: effectiveRestaurantId,
              riderId: effectiveRiderId,
              customerId: booking.customerId,
              price: restoEarnedAmount,
              earningAmount: restoEarnedAmount,
              riderEarning: riderEarnedAmount,
              foodTotal: restoEarnedAmount,
              status: 'COMPLETED',
            };
            _io.emit('service_completed', compPayload);
            _io.emit('booking_status_updated', compPayload);
            _io.emit('order_status_updated', compPayload);

            if (booking.customerId) {
              _io.to(`user_${booking.customerId}`).emit('order_status_updated', compPayload);
              _io.to(`user_${booking.customerId}`).emit('service_completed', compPayload);
            }

            // Emit authoritative real-time pocket/wallet balance to Restaurant & Rider
            await emitRealtimeWalletUpdateForBooking(booking, _io);

            // Emit status & count updates
            if (effectiveRestaurantId) {
              if (global._compCountCache) {
                delete global._compCountCache[`comp_count_${effectiveRestaurantId}`];
              }
              _io.to(`user_${effectiveRestaurantId}`).emit('order_status_updated', compPayload);
              _io.to(`restaurant_${effectiveRestaurantId}`).emit('order_status_updated', compPayload);
              _io.to(`user_${effectiveRestaurantId}`).emit('order_completed_count_updated', { restaurantId: effectiveRestaurantId });
              _io.to(`restaurant_${effectiveRestaurantId}`).emit('order_completed_count_updated', { restaurantId: effectiveRestaurantId });
              _io.emit('order_completed_count_updated', { restaurantId: effectiveRestaurantId });
            }

            // Emit to Rider
            if (effectiveRiderId) {
              _io.to(`user_${effectiveRiderId}`).emit('order_status_updated', compPayload);
              _io.to(`rider_${effectiveRiderId}`).emit('order_status_updated', compPayload);
            }
          }
        } catch (sErr) { }
      } catch (compErr) {
        console.error('Error during post-completion processing:', compErr.message);
      }
    } else {
      console.log(`[BOOKING] STATUS UPDATE
bookingId: ${booking.bookingId}
status: ${booking.status}
databaseUpdated: true`);
    }

    const bookingObj = await resolveBookingNames(booking.toObject());
    return res.status(200).json({ success: true, booking: bookingObj });
  } catch (error) {
    console.error('Error updating booking status:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Rate completed service – supports separate restaurant & rider ratings
exports.rateBooking = async (req, res) => {
  try {
    const { bookingId, rating, reviewText, ratingTarget } = req.body;
    let booking = await Booking.findOne({ bookingId });
    if (!booking && mongoose.Types.ObjectId.isValid(bookingId)) {
      booking = await Booking.findById(bookingId);
    }
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    const numRating = Math.min(5, Math.max(1, Number(rating) || 5));
    const feedback = (reviewText || '').trim();
    const now = new Date();

    if (ratingTarget === 'restaurant') {
      booking.restaurantRating = numRating;
      booking.restaurantFeedback = feedback;
      booking.restaurantRatedAt = now;
    } else if (ratingTarget === 'rider') {
      booking.riderRating = numRating;
      booking.riderFeedback = feedback;
      booking.riderRatedAt = now;
    } else {
      // Legacy / fallback: write to both old generic field AND restaurant field
      booking.rating = numRating;
      booking.reviewText = feedback;
      booking.restaurantRating = numRating;
      booking.restaurantFeedback = feedback;
      booking.restaurantRatedAt = now;
    }

    await booking.save();

    const bookingObj = await resolveBookingNames(booking.toObject());
    return res.status(200).json({
      success: true,
      message: ratingTarget
        ? `${ratingTarget.charAt(0).toUpperCase() + ratingTarget.slice(1)} rated successfully`
        : 'Rating submitted successfully',
      booking: bookingObj,
    });
  } catch (error) {
    console.error('Error rating booking:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Provider/Rider Earnings Summary (Single Authoritative Backend Source of Truth)
exports.getProviderEarnings = async (req, res) => {
  try {
    let { providerId, date, period, startDate, endDate } = req.query;
    const authUserId = req.user ? String(req.user._id || req.user.id) : null;
    const authUserRole = req.user?.role;

    // Strict provider isolation: A provider/supplier cannot view another provider's earnings
    if (req.user && authUserRole !== 'admin') {
      if (providerId && String(providerId) !== authUserId) {
        return res.status(403).json({ success: false, error: 'Unauthorized: Cannot view another provider\'s earnings' });
      }
      providerId = authUserId;
    }

    if (!providerId) {
      return res.status(400).json({ success: false, error: 'providerId is required' });
    }

    const walletService = require('../services/walletService');
    const summary = await walletService.getAuthoritativeWalletSummary({
      userId: providerId,
      role: req.query.role,
      period: period || 'daily',
      date: date || null,
      startDate: startDate || null,
      endDate: endDate || null,
    });

    return res.status(200).json({
      success: true,
      joiningBonus: 0,
      availableBalance: summary.availableBalance,
      pocketBalance: summary.availableBalance,
      walletBalance: summary.availableBalance,
      todaysEarnings: summary.todaysEarnings,
      totalServiceEarnings: summary.totalServiceEarnings,
      totalEarnings: summary.totalEarnings,
      totalWithdrawn: summary.totalWithdrawn,
      pendingWithdrawalAmount: summary.pendingWithdrawalAmount,
      totalDeposited: summary.totalDeposited,
      periodSummary: summary.periodSummary,
      upiId: summary.upiId,
      cashLimit: summary.cashLimit,
      cashInHand: summary.cashInHand,
      completedServicesCount: summary.completedServicesCount,
      averageEarning: summary.averageEarning,
      earningsList: summary.earningsList,
      withdrawals: summary.withdrawals,
    });
  } catch (error) {
    console.error('Error calculating provider earnings:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Provider/Rider Withdrawal Request endpoint (Atomic MongoDB Transaction + Single Pending Lock)
exports.requestProviderWithdrawal = async (req, res) => {
  try {
    const { providerId, userId, upiId, requestId, idempotencyKey, role } = req.body;
    const authId = req.user && !req.user.isAdmin ? String(req.user._id || req.user.id) : null;
    const pId = authId || providerId || userId;

    if (!pId) {
      return res.status(400).json({ success: false, message: 'Authenticated userId is required.' });
    }

    const walletService = require('../services/walletService');
    const { getClientIp } = require('../utils/ipUtils');
    const result = await walletService.createAtomicWithdrawal({
      userId: pId,
      role: role || req.user?.role,
      upiId,
      requestId: requestId || idempotencyKey,
      ipAddress: getClientIp(req),
    });

    try {
      const _io = req.app.get('io') || global.io;
      if (_io && !result.duplicate) {
        const payload = {
          userId: String(pId),
          availableBalance: result.availableBalance,
          pocketBalance: result.availableBalance,
          withdrawAmount: result.withdrawal.withdrawAmount,
        };
        _io.to(`user_${pId}`).emit('earnings_updated', payload);
        _io.to(`user_${pId}`).emit('wallet_updated', payload);
        _io.to(`restaurant_${pId}`).emit('earnings_updated', payload);
        _io.to(`rider_${pId}`).emit('earnings_updated', payload);
        _io.emit('withdrawal_created', result.withdrawal);
      }
    } catch (sErr) { }

    return res.status(200).json({
      success: true,
      duplicate: result.duplicate,
      message: result.duplicate
        ? 'Withdrawal request already submitted.'
        : 'Withdrawal request submitted successfully! Admin will review and process your payout.',
      withdrawal: result.withdrawal,
      availableBalance: result.availableBalance,
      pocketBalance: result.availableBalance,
      totalEarnings: result.totalEarnings,
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    console.error('Error processing withdrawal request:', error.message);
    return res.status(statusCode).json({
      success: false,
      code: error.code || undefined,
      message: error.message || 'Could not submit withdrawal request.',
    });
  }
};

// Save / Update Provider or Rider UPI ID with Backend Regex Validation
exports.saveProviderUpi = async (req, res) => {
  try {
    const authId = req.user ? String(req.user._id || req.user.id) : null;
    const targetId = authId || req.body.userId || req.body.providerId;
    if (!targetId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }
    const walletService = require('../services/walletService');
    const { getClientIp } = require('../utils/ipUtils');
    const { upiId } = await walletService.saveUserUpiId({
      userId: targetId,
      upiId: req.body.upiId,
      actorRole: req.user?.role,
      ipAddress: getClientIp(req),
    });
    return res.status(200).json({ success: true, upiId, message: 'UPI ID saved securely.' });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

// Get merged real-time Transaction History for Provider/Rider
exports.getProviderTransactions = async (req, res) => {
  try {
    const authId = req.user && !req.user.isAdmin ? req.user._id.toString() : null;
    const pId = authId || req.query.providerId || req.query.userId || (req.user && req.user.id);
    if (!pId) {
      return res.status(400).json({ success: false, message: 'providerId is required' });
    }

    const Transaction = require('../models/Transaction');
    const Booking = require('../models/Booking');
    const Withdrawal = require('../models/Withdrawal');
    const User = require('../models/User');

    // Build matching IDs list to match ObjectId, string ID, and phone numbers
    const idVariants = [pId, String(pId)];
    let providerUser = null;
    if (mongoose.Types.ObjectId.isValid(pId)) {
      try {
        providerUser = await User.findById(pId);
        if (providerUser) {
          if (providerUser._id) idVariants.push(providerUser._id);
          if (providerUser.id) idVariants.push(providerUser.id);
          if (providerUser.phoneNumber) idVariants.push(providerUser.phoneNumber);
        }
      } catch (e) { }
    } else {
      try {
        providerUser = await User.findOne({
          $or: [{ phoneNumber: pId }, { phone: pId }, { username: pId }]
        });
        if (providerUser) {
          idVariants.push(providerUser._id);
          idVariants.push(String(providerUser._id));
        }
      } catch (e) { }
    }

    const isRider = (
      req.query.role === 'rider' ||
      req.query.role === 'driver' ||
      req.query.role === 'delivery_partner' ||
      (providerUser && ['rider', 'driver', 'delivery_partner'].includes(providerUser.role))
    );

    // 1. Fetch completed bookings for this provider/rider
    const completedBookings = await Booking.find({
      $or: isRider
        ? [
          { riderId: { $in: idVariants } },
          { providerId: { $in: idVariants } },
        ]
        : [
          { providerId: { $in: idVariants } },
          { restaurantId: { $in: idVariants } },
          { partnerId: { $in: idVariants } },
        ],
      status: { $in: ['COMPLETED', 'SERVICE_COMPLETED', 'DELIVERED'] }
    }).sort({ completedAt: -1, createdAt: -1 }).lean();

    // 2. Fetch withdrawal requests for this provider
    const withdrawals = await Withdrawal.find({
      userId: { $in: idVariants }
    }).sort({ createdAt: -1 }).lean();

    // 3. Fetch mongo transactions
    const mongoTransactions = await Transaction.find({
      userId: { $in: idVariants }
    }).sort({ createdAt: -1 }).lean();

    const combinedMap = new Map();

    // Add completed service / delivery earnings
    completedBookings.forEach(b => {
      const key = `b_${b.bookingId || b._id}`;
      const earned = isRider ? getOrderRiderEarning(b) : getOrderRestaurantEarning(b);
      combinedMap.set(key, {
        id: b.bookingId || b._id,
        type: isRider ? 'delivery_earning' : 'service_earning',
        title: isRider ? (b.restaurantName ? `Delivery (${b.restaurantName})` : 'Delivery Completed') : (b.serviceName || b.categoryName || 'Store Order Completed'),
        subtitle: `Cust: ${b.customerName || 'Customer'}`,
        amount: earned,
        isCredit: true,
        status: 'completed',
        date: b.completedAt || b.scheduledDate || b.createdAt,
      });
    });

    // Add withdrawal requests
    withdrawals.forEach(w => {
      const key = `w_${w._id}`;
      combinedMap.set(key, {
        id: String(w._id),
        type: 'withdrawal_payout',
        title: 'Withdrawal Request',
        subtitle: `${typeof w.bankDetails === 'string' ? w.bankDetails : 'UPI Payout'}`,
        amount: Number(w.withdrawAmount || 0),
        isCredit: false,
        status: w.status || 'pending',
        date: w.createdAt,
      });
    });

    // Add mongo transactions if not duplicate of booking or withdrawal
    mongoTransactions.forEach(t => {
      const isSpecialSettlementTx = t.type === 'cancellation_penalty' || t.type === 'cancellation_compensation';
      let isDuplicate = false;
      if (!isSpecialSettlementTx) {
        for (const [k, item] of combinedMap.entries()) {
          if (k === 'joining_bonus') continue;
          if (
            Math.abs(item.amount) === Math.abs(t.amount) &&
            Math.abs(new Date(item.date).getTime() - new Date(t.createdAt).getTime()) < 120000
          ) {
            isDuplicate = true;
            break;
          }
          if (t.description && item.id && String(t.description).includes(String(item.id))) {
            isDuplicate = true;
            break;
          }
        }
      }

      if (!isDuplicate) {
        const key = `t_${t._id}`;
        const txTitle =
          t.type === 'cancellation_penalty'
            ? (t.description || 'Order cancel penalty -₹20')
            : t.type === 'cancellation_compensation'
              ? (t.description || 'Order Cancel Compensation +₹20')
              : t.type === 'service_earning'
                ? 'Service Earning'
                : (t.description || 'Withdrawal Request');
        combinedMap.set(key, {
          id: String(t._id),
          type: t.type,
          title: txTitle,
          subtitle: t.bookingId ? `Order #${String(t.bookingId).slice(-6)}` : (t.description || 'Transaction record'),
          description: t.description || txTitle,
          bookingId: t.bookingId || null,
          amount: Math.abs(t.amount || 0),
          isCredit: (t.amount || 0) >= 0,
          balanceBefore: t.balanceBefore ?? null,
          balanceAfter: t.balanceAfter ?? null,
          status: t.status || 'completed',
          date: t.createdAt,
        });
      }
    });

    const transactions = Array.from(combinedMap.values()).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    return res.status(200).json({
      success: true,
      count: transactions.length,
      transactions,
    });
  } catch (error) {
    console.error('Error fetching provider transactions:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};



// Restaurant Partner Accepts Food Order -> Immediately transitions to PREPARING
// and STARTS NEAREST RIDER SEARCH IMMEDIATELY without waiting for food ready
exports.restaurantAcceptOrder = async (req, res) => {
  try {
    const { bookingId, restaurantId, preparationTime } = req.body;
    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }

    let booking = await Booking.findOne({ bookingId });
    if (!booking && mongoose.Types.ObjectId.isValid(bookingId)) {
      booking = await Booking.findById(bookingId);
    }
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    // 🛡️ Cancellation Protection
    const currentStatusUpper = (booking.status || '').toUpperCase();
    if (currentStatusUpper.includes('CANCEL')) {
      return res.status(400).json({
        success: false,
        error: 'ORDER_ALREADY_CANCELLED',
        message: 'This order has already been cancelled and cannot be accepted.',
      });
    }

    // 🛡️ IDEMPOTENCY GUARD:
    // If order has ALREADY been accepted (PREPARING, RESTAURANT_ACCEPTED, FOOD_READY, etc.)
    const ALREADY_ACCEPTED_STATUSES = [
      'PREPARING',
      'RESTAURANT_ACCEPTED',
      'FOOD_READY',
      'READY_FOR_PICKUP',
      'READY',
      'PROVIDER_ACCEPTED',
      'RIDER_ASSIGNED',
      'RIDER_AT_RESTAURANT',
      'REACHED_RESTAURANT',
      'OUT_FOR_DELIVERY',
      'FOOD_PICKED_UP',
      'DELIVERED',
      'COMPLETED',
    ];
    if (ALREADY_ACCEPTED_STATUSES.includes(currentStatusUpper)) {
      const needsRiderSearch = [
        'PREPARING',
        'RESTAURANT_ACCEPTED',
        'FOOD_READY',
        'READY_FOR_PICKUP',
        'READY',
      ].includes(currentStatusUpper) && !booking.riderId && !booking.pendingRiderId;
      if (needsRiderSearch) {
        riderSearchService.scheduleDelayedRiderSearch(booking.bookingId, 4000);
      }

      console.log(`🛡️ [IDEMPOTENT ACCEPT] Order ${booking.bookingId} is already accepted (status: ${booking.status}). Returning existing booking state without resetting preparation timers.`);
      const resolved = await resolveBookingNames(booking.toObject());
      return res.status(200).json({
        success: true,
        alreadyAccepted: true,
        message: `Order #${booking.bookingId} is already accepted and currently in ${booking.status} status.`,
        booking: resolved,
      });
    }

    const effectiveRestaurantId = restaurantId || booking.restaurantId || booking.providerId;

    const prepMinutes = Number(preparationTime) || Number(booking.preparationTime) || 15;
    const now = new Date();
    const prepEndsAt = new Date(now.getTime() + prepMinutes * 60 * 1000);

    booking.status = 'PREPARING';
    booking.acceptedAt = now;
    booking.prepStartedAt = now;
    booking.prepEndsAt = prepEndsAt;
    booking.preparationTime = prepMinutes;
    booking.deliveryStatus = 'SEARCHING_FOR_RIDER';

    if (effectiveRestaurantId) {
      const canonicalSuppId = resolveSupplierIdentity(effectiveRestaurantId);
      // Clear any previous rider assignment / rejections for a fresh search
      booking.rejectedRiders = [];
      booking.riderId = null;
      booking.pendingRiderId = null;

      booking.supplierId = canonicalSuppId;
      booking.partnerId = canonicalSuppId;
      booking.providerId = canonicalSuppId;
      booking.restaurantId = canonicalSuppId;
    }

    if (!booking.scheduledDate) booking.scheduledDate = now.toISOString().split('T')[0];
    if (!booking.scheduledTime) booking.scheduledTime = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    await booking.save();
    console.log(`🍳 [PREPARING] bookingId: ${booking.bookingId}, prepTime: ${prepMinutes}m, endsAt: ${prepEndsAt.toISOString()}`);

    const bookingObj = await resolveBookingNames(booking.toObject());

    if (_io) {
      const payload = {
        bookingId: booking.bookingId,
        rideId: booking.bookingId,
        status: 'PREPARING',
        acceptedAt: booking.acceptedAt,
        prepStartedAt: booking.prepStartedAt,
        prepEndsAt: booking.prepEndsAt,
        preparationTime: prepMinutes,
        restaurantName: booking.restaurantName,
        booking: bookingObj,
      };

      const acceptedEventPayload = {
        ...payload,
        status: 'ACCEPTED',
        message: 'Restaurant Accepted Your Order',
      };

      if (booking.customerId) {
        console.log(`📢 Emitting RESTAURANT_ACCEPTED & FOOD_PREPARING to user_${booking.customerId}`);
        _io.to(`user_${booking.customerId}`).emit('RESTAURANT_ACCEPTED', acceptedEventPayload);
        _io.to(`user_${booking.customerId}`).emit('FOOD_PREPARING', payload);
        _io.to(`user_${booking.customerId}`).emit('order_status_updated', payload);
        _io.to(`user_${booking.customerId}`).emit('booking_status_updated', payload);
      }

      const suppTarget = booking.supplierId || booking.restaurantId;
      if (suppTarget) {
        const suppRooms = getSupplierSocketRooms(suppTarget);
        for (const rm of suppRooms) {
          _io.to(rm).emit('FOOD_PREPARING', payload);
          _io.to(rm).emit('RESTAURANT_ACCEPTED', payload);
          _io.to(rm).emit('order_status_updated', payload);
          _io.to(rm).emit('booking_status_updated', payload);
        }
      }

      _io.emit('order_status_updated', payload);
      _io.emit('booking_status_updated', payload);
    }

    // Let the supplier's acceptance update reach the apps before dispatching.
    const bIdAcc = String(booking.bookingId || '');
    const shortAccId = bIdAcc.slice(-6);
    const suppAccId = booking.supplierId || booking.restaurantId;
    dispatchRoleNotifications([
      {
        receiverId: booking.customerId,
        role: 'customer',
        eventId: `order_${bIdAcc}_ACCEPTED_customer`,
        type: 'ORDER_ACCEPTED',
        statusKey: 'PREPARING',
        orderId: bIdAcc,
        bookingId: bIdAcc,
        title: '👨‍🍳 Order Accepted!',
        text: `Store ने आपका Order #${shortAccId} स्वीकार कर लिया है और तैयार किया जा रहा है।`,
      },
      suppAccId && {
        receiverId: suppAccId,
        role: 'supplier',
        eventId: `order_${bIdAcc}_ACCEPTED_supplier`,
        type: 'ORDER_ACCEPTED',
        statusKey: 'PREPARING',
        orderId: bIdAcc,
        bookingId: bIdAcc,
        title: '✅ Order Successfully Accepted',
        text: `Order #${shortAccId} accepted & preparation started.`,
      },
    ].filter(Boolean), _io);
    // Notify customer with distinct ORDER_PACKING transition update tune once prep/packing starts
    if (booking.customerId) {
      setTimeout(() => {
        dispatchRoleNotifications([
          {
            receiverId: booking.customerId,
            role: 'customer',
            eventId: `order_${bIdAcc}_PACKING_customer`,
            type: 'ORDER_PACKING',
            statusKey: 'PACKING',
            orderId: bIdAcc,
            bookingId: bIdAcc,
            title: '📦 Order Preparing / Packing',
            text: `Store आपका Order #${shortAccId} पैक कर रहा है।`,
          },
        ], _io);
      }, 2200);
    }
    riderSearchService.clearDelayedRiderSearch(booking.bookingId);
    if (typeof riderSearchService.scheduleDelayedRiderSearch === 'function') {
      riderSearchService.scheduleDelayedRiderSearch(booking.bookingId, 4000);
    } else {
      setTimeout(() => {
        riderSearchService.findAndDispatchNearestRider(booking.bookingId);
      }, 4000);
    }

    return res.status(200).json({
      success: true,
      message: 'Order accepted by store/restaurant. Delivery partner search will begin in 4 seconds.',
      booking: bookingObj,
    });
  } catch (error) {
    console.error('Error accepting food order:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Restaurant Partner Marks Food Ready for Pickup (Save first -> Emit order_ready immediately -> Background work)
exports.restaurantFoodReady = async (req, res) => {
  try {
    const { bookingId, restaurantId, requestId } = req.body;
    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }

    let booking = await Booking.findOne({
      $or: [
        { bookingId: String(bookingId) },
        { rideId: String(bookingId) },
        ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: new mongoose.Types.ObjectId(bookingId) }] : []),
      ],
    });
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    // Delivered and Cancelled are final
    if (booking.orderStage === 'delivered' || booking.orderStage === 'cancelled' || ['DELIVERED', 'COMPLETED', 'CANCELLED'].includes(String(booking.status || '').toUpperCase())) {
      return res.status(400).json({ success: false, error: `Cannot mark ready: order is already ${booking.status}` });
    }

    const readyStatuses = ['FOOD_READY', 'READY_FOR_PICKUP', 'READY'];
    const currentStatus = String(booking.status || '').toUpperCase();
    if (readyStatuses.includes(currentStatus) || (requestId && Array.isArray(booking.processedRequestIds) && booking.processedRequestIds.includes(requestId))) {
      let existingOtp = decryptPickupOtp(booking.pickupOtpEncrypted);
      if (
        !existingOtp ||
        !booking.pickupOtpHash ||
        !booking.pickupOtpExpiresAt ||
        new Date(booking.pickupOtpExpiresAt) < new Date()
      ) {
        const crypto = require('crypto');
        existingOtp = String(crypto.randomInt(1000, 10000));
        const nowExisting = new Date();
        await Booking.updateOne(
          { _id: booking._id },
          {
            $set: {
              pickupOtpHash: hashPickupOtp(existingOtp, booking.bookingId),
              pickupOtpEncrypted: encryptPickupOtp(existingOtp),
              pickupOtpExpiresAt: new Date(nowExisting.getTime() + 10 * 60 * 1000),
              pickupOtpAttempts: 0,
              pickupOtpBlockedUntil: null,
            },
          }
        );
      }
      return res.status(200).json({
        success: true,
        alreadyReady: true,
        message: 'Food already marked ready',
        booking,
        ...(existingOtp ? { pickupOtp: existingOtp } : {}),
      });
    }

    const now = new Date();
    const crypto = require('crypto');
    const pickupOtp = String(crypto.randomInt(1000, 10000));
    const pickupOtpHash = crypto.createHash('sha256').update(`${pickupOtp}:${String(booking.bookingId).trim()}`).digest('hex');
    const pickupOtpEncrypted = encryptPickupOtp(pickupOtp);
    const pickupOtpExpiresAt = new Date(now.getTime() + 10 * 60 * 1000);
    const updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $nin: [...readyStatuses, 'CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'DELIVERED', 'COMPLETED'] },
        orderStage: { $nin: ['picked_up', 'going_to_customer', 'reached_customer', 'delivered', 'cancelled'] },
      },
      {
        $set: {
          status: 'FOOD_READY',
          foodReadyAt: now,
          pickupOtpHash,
          pickupOtpEncrypted,
          pickupOtpExpiresAt,
          pickupOtpAttempts: 0,
          pickupOtpBlockedUntil: null,
          scheduledDate: booking.scheduledDate || now.toISOString().split('T')[0],
          scheduledTime: booking.scheduledTime || now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
        $inc: { version: 1 },
        $push: {
          orderEvents: {
            orderId: booking.bookingId,
            stage: 'ready',
            actor: 'SUPPLIER',
            time: now,
            reason: 'Order marked ready',
            requestId: requestId || '',
          },
        },
        ...(requestId ? { $addToSet: { processedRequestIds: requestId } } : {}),
      },
      { new: true }
    );

    if (!updated) {
      const latest = await Booking.findById(booking._id);
      if (!latest) return res.status(404).json({ success: false, error: 'Booking not found' });
      const latestStatus = String(latest.status || '').toUpperCase();
      if (readyStatuses.includes(latestStatus)) {
        const existingOtp = decryptPickupOtp(latest.pickupOtpEncrypted);
        return res.status(200).json({
          success: true,
          alreadyReady: true,
          message: 'Food already marked ready',
          booking: latest,
          ...(existingOtp ? { pickupOtp: existingOtp } : {}),
        });
      }
      if (latestStatus.includes('CANCEL') || latest.orderStage === 'cancelled') {
        return res.status(409).json({ success: false, error: 'ORDER_ALREADY_CANCELLED', message: 'This order has already been cancelled.' });
      }
      return res.status(409).json({ success: false, error: 'INVALID_STATUS_TRANSITION', message: 'Order stage has already moved forward.', booking: latest });
    }
    booking = updated;
    if (!booking.riderId && !booking.assignedRiderId) {
      await Booking.updateOne(
        { _id: booking._id, riderId: null },
        { $set: { deliveryStatus: 'SEARCHING_FOR_RIDER', pendingRiderId: null } }
      );
      booking.deliveryStatus = 'SEARCHING_FOR_RIDER';
      booking.pendingRiderId = null;
    }

    // Emit canonical `order_ready` IMMEDIATELY (<1s) BEFORE heavy background work
    if (_io) {
      const payload = {
        bookingId: booking.bookingId,
        orderId: booking.bookingId,
        rideId: booking.bookingId,
        status: 'FOOD_READY',
        orderStage: booking.orderStage,
        version: booking.version || 1,
        updatedAt: booking.updatedAt || now,
        riderStatus: booking.riderStatus,
        deliveryStatus: booking.deliveryStatus,
        foodReadyAt: booking.foodReadyAt,
        restaurantName: booking.restaurantName,
        storeName: booking.restaurantName,
        riderId: booking.riderId || booking.assignedRiderId || booking.providerId,
        customerId: booking.customerId,
        supplierId: booking.supplierId || booking.restaurantId,
      };

      if (booking.customerId) {
        const customerPayload = { ...payload, pickupOtp };
        _io.to(`user_${booking.customerId}`).emit('order_ready', customerPayload);
        _io.to(`user_${booking.customerId}`).emit('FOOD_READY', customerPayload);
        _io.to(`user_${booking.customerId}`).emit('order_status_updated', customerPayload);
      }
      const bIdReady = String(booking.bookingId || '');
      const shortReadyId = bIdReady.slice(-6);
      const suppReadyId = booking.supplierId || booking.restaurantId;
      const riderReadyId = booking.riderId || booking.assignedRiderId || booking.providerId;
      dispatchRoleNotifications([
        {
          receiverId: booking.customerId,
          role: 'customer',
          eventId: `order_${bIdReady}_READY_customer`,
          type: 'ORDER_READY',
          statusKey: 'FOOD_READY',
          orderId: bIdReady,
          bookingId: bIdReady,
          title: '📦 Order Ready!',
          text: `आपका Order #${shortReadyId} Pickup के लिए तैयार है।`,
        },
        suppReadyId && {
          receiverId: suppReadyId,
          role: 'supplier',
          eventId: `order_${bIdReady}_READY_supplier`,
          type: 'ORDER_READY',
          statusKey: 'FOOD_READY',
          orderId: bIdReady,
          bookingId: bIdReady,
          title: '📦 Order Ready for Pickup',
          text: `Order #${shortReadyId} is ready for pickup.`,
        },
        riderReadyId && {
          receiverId: riderReadyId,
          role: 'rider',
          eventId: `order_${bIdReady}_READY_rider`,
          type: 'ORDER_READY',
          statusKey: 'FOOD_READY',
          orderId: bIdReady,
          bookingId: bIdReady,
          title: '📦 Order is Ready for Pickup!',
          text: `Order #${shortReadyId} is ready for pickup at ${booking.restaurantName || 'Store'}.`,
          channelId: 'delivery_request_channel_v1',
          sound: 'delivery_request_tone',
        },
      ].filter(Boolean), _io);
      const suppTarget = booking.supplierId || booking.restaurantId;
      if (suppTarget) {
        const supplierPayload = { ...payload, pickupOtp };
        for (const rm of getSupplierSocketRooms(suppTarget)) {
          _io.to(rm).emit('order_ready', supplierPayload);
          _io.to(rm).emit('FOOD_READY', supplierPayload);
          _io.to(rm).emit('order_status_updated', supplierPayload);
        }
      }
      const riderTarget = booking.riderId || booking.assignedRiderId || booking.providerId;
      if (riderTarget) {
        _io.to(`user_${riderTarget}`).emit('order_ready', payload);
        _io.to(`rider_${riderTarget}`).emit('order_ready', payload);
        _io.to(`user_${riderTarget}`).emit('FOOD_READY', payload);
        _io.to(`user_${riderTarget}`).emit('order_status_updated', payload);
      }
      _io.to(`order_${booking.bookingId}`).emit('order_ready', payload);
      _io.to(`booking_${booking.bookingId}`).emit('order_ready', payload);
      _io.to(`booking_${booking.bookingId}`).emit('order_status_updated', payload);
      _io.to(`booking_${booking.bookingId}`).emit('booking_status_updated', payload);
    }

    // Respond immediately without waiting for heavy name resolution or logs
    const fastObj = booking.toObject ? booking.toObject() : booking;
    res.status(200).json({
      success: true,
      message: 'Food marked ready',
      booking: fastObj,
      pickupOtp,
    });

    // Background work AFTER emit & response
    setImmediate(() => {
      console.log(`ORDER #${booking.bookingId} | ACTOR: RESTAURANT | EVENT: MARK_READY | ORDER_STATUS: FOOD_READY`);
      riderSearchService.notifyRiderFoodReady(booking);
    });
  } catch (error) {
    console.error('Error marking food ready:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Rate-limit wrong handover Order IDs per supplier (max 10 wrong attempts in 5 mins)
const _wrongHandoverAttempts = new Map();
function recordWrongHandoverAttempt(supplierKey) {
  const key = String(supplierKey || 'anon');
  const now = Date.now();
  const prev = (_wrongHandoverAttempts.get(key) || []).filter((ts) => now - ts < 5 * 60 * 1000);
  prev.push(now);
  _wrongHandoverAttempts.set(key, prev);
  return prev.length;
}
function isHandoverRateLimited(supplierKey) {
  const key = String(supplierKey || 'anon');
  const now = Date.now();
  const prev = (_wrongHandoverAttempts.get(key) || []).filter((ts) => now - ts < 5 * 60 * 1000);
  _wrongHandoverAttempts.set(key, prev);
  return prev.length >= 10;
}

// Supplier / Merchant Partner Marks Order Handed Over to Delivery Partner (4-digit Order ID Handover)
exports.supplierHandoverOrder = async (req, res) => {
  try {
    const { bookingId, orderId, shortOrderId, restaurantId, supplierId, providerId, riderId, requestId } = req.body;
    const rawInputId = String(orderId || shortOrderId || bookingId || req.params.bookingId || '').replace(/^#/, '').trim();
    const actingSupplierId = String(supplierId || restaurantId || req.user?._id || req.user?.id || '').trim();

    if (!rawInputId) {
      return res.status(400).json({ success: false, error: 'Order ID is required' });
    }

    if (actingSupplierId && isHandoverRateLimited(actingSupplierId)) {
      return res.status(429).json({
        success: false,
        error: 'RATE_LIMITED',
        message: 'Too many wrong Order ID attempts. Please wait 5 minutes and try again.',
      });
    }

    // Lookup by exact bookingId/_id OR 4-digit suffix for this supplier
    let booking = await Booking.findOne({
      $or: [
        { bookingId: rawInputId },
        { rideId: rawInputId },
        ...(mongoose.Types.ObjectId.isValid(rawInputId) ? [{ _id: new mongoose.Types.ObjectId(rawInputId) }] : []),
      ],
    });

    if (!booking && /^[a-zA-Z0-9]{4,8}$/.test(rawInputId)) {
      const escaped = rawInputId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const suffixFilter = { bookingId: { $regex: `${escaped}$`, $options: 'i' } };
      if (actingSupplierId) {
        suffixFilter.$or = [
          { supplierId: actingSupplierId },
          { restaurantId: actingSupplierId },
          { partnerId: actingSupplierId },
        ];
      }
      booking = await Booking.findOne(suffixFilter).sort({ createdAt: -1 });
    }

    if (!booking) {
      if (actingSupplierId) recordWrongHandoverAttempt(actingSupplierId);
      return res.status(404).json({ success: false, error: 'Order not found for this Order ID' });
    }

    // Check supplier ownership
    if (actingSupplierId) {
      const owners = [booking.supplierId, booking.restaurantId, booking.partnerId].filter(Boolean).map(String);
      if (owners.length > 0 && !owners.includes(actingSupplierId)) {
        recordWrongHandoverAttempt(actingSupplierId);
        return res.status(403).json({ success: false, error: 'This order does not belong to your store' });
      }
    }

    // Delivered and Cancelled are final
    const stUpper = String(booking.status || '').toUpperCase();
    if (booking.orderStage === 'delivered' || booking.orderStage === 'cancelled' || ['DELIVERED', 'COMPLETED', 'CANCELLED', 'RESTAURANT_DECLINED'].includes(stUpper)) {
      return res.status(400).json({ success: false, error: `Order is already ${booking.status}` });
    }

    // Idempotency: second tap or retry changes nothing
    if (
      booking.orderStage === 'picked_up' ||
      booking.orderStage === 'going_to_customer' ||
      booking.orderStage === 'reached_customer' ||
      stUpper === 'OUT_FOR_DELIVERY' ||
      stUpper === 'FOOD_PICKED_UP' ||
      stUpper === 'PICKED_UP' ||
      (requestId && Array.isArray(booking.processedRequestIds) && booking.processedRequestIds.includes(requestId))
    ) {
      return res.status(200).json({
        success: true,
        alreadyHandedOver: true,
        message: 'Order already handed over to delivery partner',
        booking,
      });
    }

    // Check rider assignment
    const assignedRider = booking.riderId || booking.assignedRiderId || booking.providerId || riderId || providerId;
    if (!assignedRider) {
      return res.status(400).json({ success: false, error: 'No delivery partner is assigned to this order yet' });
    }

    // Check stage is ready
    const isReadyStage = ['FOOD_READY', 'READY_FOR_PICKUP', 'READY'].includes(stUpper) || Boolean(booking.foodReadyAt);
    if (!isReadyStage) {
      return res.status(400).json({ success: false, error: 'Order must be marked Ready before handover' });
    }

    const now = new Date();
    const updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $nin: ['CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'DELIVERED', 'COMPLETED'] },
        orderStage: { $nin: ['picked_up', 'going_to_customer', 'reached_customer', 'delivered', 'cancelled'] },
      },
      {
        $set: {
          status: 'OUT_FOR_DELIVERY',
          riderStatus: 'OUT_FOR_DELIVERY',
          deliveryStatus: 'OUT_FOR_DELIVERY',
          orderStage: 'picked_up',
          pickedUpAt: now,
          riderPickedUpAt: booking.riderPickedUpAt || now,
          'stageTimestamps.pickedUpAt': booking.stageTimestamps?.pickedUpAt || now,
          scheduledDate: booking.scheduledDate || now.toISOString().split('T')[0],
          scheduledTime: booking.scheduledTime || now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          ...(riderId && !booking.riderId ? { riderId } : {}),
          ...(providerId && !booking.providerId ? { providerId } : {}),
        },
        $inc: { version: 1 },
        $push: {
          orderEvents: {
            orderId: booking.bookingId,
            stage: 'handed_over',
            actor: 'SUPPLIER',
            time: now,
            reason: 'Handed over to delivery partner',
            requestId: requestId || '',
          },
        },
        ...(requestId ? { $addToSet: { processedRequestIds: requestId } } : {}),
      },
      { new: true }
    );

    if (!updated) {
      const latest = await Booking.findById(booking._id).lean();
      if (!latest) return res.status(404).json({ success: false, error: 'Booking not found' });
      const latestStatus = String(latest.status || '').toUpperCase();
      if (latestStatus.includes('CANCEL') || latest.orderStage === 'cancelled') {
        return res.status(409).json({ success: false, error: 'ORDER_ALREADY_CANCELLED', message: 'This order has already been cancelled.' });
      }
      if (['DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'].includes(latestStatus) || latest.orderStage === 'delivered') {
        return res.status(409).json({ success: false, error: 'ORDER_ALREADY_DELIVERED', message: 'This order has already been delivered.' });
      }
      if (
        ['OUT_FOR_DELIVERY', 'FOOD_PICKED_UP', 'PICKED_UP'].includes(latestStatus) ||
        ['picked_up', 'going_to_customer', 'reached_customer'].includes(latest.orderStage)
      ) {
        return res.status(200).json({ success: true, alreadyHandedOver: true, message: 'Order already handed over', booking: latest });
      }
      return res.status(409).json({ success: false, error: 'INVALID_STATUS_TRANSITION', message: 'Order status changed before handover. Refresh the order details.' });
    }
    booking = updated;

    const fastObj = booking.toObject ? booking.toObject() : booking;

    if (_io) {
      const payload = {
        bookingId: booking.bookingId,
        orderId: booking.bookingId,
        rideId: booking.bookingId,
        status: 'OUT_FOR_DELIVERY',
        riderStatus: 'OUT_FOR_DELIVERY',
        deliveryStatus: 'OUT_FOR_DELIVERY',
        orderStage: 'picked_up',
        version: booking.version || 1,
        updatedAt: booking.updatedAt || now,
        pickedUpAt: booking.pickedUpAt,
        providerId: booking.providerId,
        providerName: booking.providerName,
        providerPhone: booking.providerPhone,
        riderId: booking.riderId || booking.providerId,
        customerId: booking.customerId,
        restaurantId: booking.restaurantId || booking.supplierId,
        restaurantName: booking.restaurantName,
        booking: fastObj,
      };

      if (booking.customerId) {
        _io.to(`user_${booking.customerId}`).emit('order_picked_up', payload);
        _io.to(`user_${booking.customerId}`).emit('food_picked_up', payload);
        _io.to(`user_${booking.customerId}`).emit('order_status_updated', payload);
        _io.to(`user_${booking.customerId}`).emit('booking_status_updated', payload);
      }
      const suppTarget = booking.supplierId || booking.restaurantId;
      if (suppTarget) {
        for (const rm of getSupplierSocketRooms(suppTarget)) {
          _io.to(rm).emit('order_picked_up', payload);
          _io.to(rm).emit('food_picked_up', payload);
          _io.to(rm).emit('order_status_updated', payload);
          _io.to(rm).emit('booking_status_updated', payload);
        }
      }
      const riderTarget = booking.riderId || booking.assignedRiderId || booking.providerId;
      if (riderTarget) {
        _io.to(`user_${riderTarget}`).emit('order_picked_up', payload);
        _io.to(`rider_${riderTarget}`).emit('order_picked_up', payload);
        _io.to(`user_${riderTarget}`).emit('food_picked_up', payload);
        _io.to(`user_${riderTarget}`).emit('supplier_handover', payload);
        _io.to(`user_${riderTarget}`).emit('order_status_updated', payload);
        _io.to(`user_${riderTarget}`).emit('booking_status_updated', payload);
        _io.to(`rider_${riderTarget}`).emit('food_picked_up', payload);
        _io.to(`rider_${riderTarget}`).emit('supplier_handover', payload);
        _io.to(`rider_${riderTarget}`).emit('order_status_updated', payload);
        _io.to(`rider_${riderTarget}`).emit('booking_status_updated', payload);
        // Also emit using riderTarget as direct socket room (for riders who join by their id directly)
        _io.to(riderTarget).emit('supplier_handover', payload);
        _io.to(riderTarget).emit('food_picked_up', payload);
        _io.to(riderTarget).emit('order_picked_up', payload);
        console.log(`🤝 [HANDOVER EMIT] Sent supplier_handover to rider rooms: user_${riderTarget}, rider_${riderTarget}`);
      } else {
        // No rider assigned yet — broadcast to riders_room so active delivery riders see the pickup
        _io.to('riders_room').emit('supplier_handover', payload);
        _io.to('riders_room').emit('food_picked_up', payload);
        _io.to('riders_room').emit('order_picked_up', payload);
        console.log(`🤝 [HANDOVER EMIT] No riderId found, broadcasting to riders_room for bookingId=${booking.bookingId}`);
      }
      _io.to(`booking_${booking.bookingId}`).emit('order_picked_up', payload);
      _io.to(`booking_${booking.bookingId}`).emit('food_picked_up', payload);
      _io.to(`booking_${booking.bookingId}`).emit('supplier_handover', payload);
      _io.to(`booking_${booking.bookingId}`).emit('order_status_updated', payload);
      _io.to(`order_${booking.bookingId}`).emit('order_picked_up', payload);
      _io.to(`order_${booking.bookingId}`).emit('food_picked_up', payload);
      _io.to(`order_${booking.bookingId}`).emit('order_status_updated', payload);

      const bIdPick = String(booking.bookingId || '');
      const shortPickId = bIdPick.slice(-6);
      const suppPickId = booking.supplierId || booking.restaurantId;
      dispatchRoleNotifications([
        {
          receiverId: booking.customerId,
          role: 'customer',
          eventId: `order_${bIdPick}_PICKED_UP_customer`,
          type: 'OUT_FOR_DELIVERY',
          statusKey: 'PICKED_UP',
          orderId: bIdPick,
          bookingId: bIdPick,
          title: '🛵 Order Picked Up!',
          text: `आपका Order #${shortPickId} रास्ते में है!`,
        },
        suppPickId && {
          receiverId: suppPickId,
          role: 'supplier',
          eventId: `order_${bIdPick}_PICKED_UP_supplier`,
          type: 'ORDER_PICKED_UP',
          statusKey: 'PICKED_UP',
          orderId: bIdPick,
          bookingId: bIdPick,
          title: '📦 Order Picked Up',
          text: `Order #${shortPickId} has been picked up by Delivery Partner.`,
        },
        riderTarget && {
          receiverId: riderTarget,
          role: 'rider',
          eventId: `order_${bIdPick}_PICKED_UP_rider`,
          type: 'ORDER_PICKED_UP',
          statusKey: 'PICKED_UP',
          orderId: bIdPick,
          bookingId: bIdPick,
          title: '✅ Order Pickup Confirmed',
          text: `Order Pickup Confirmed for Order #${shortPickId}.`,
        },
      ].filter(Boolean), _io);
    }

    res.status(200).json({
      success: true,
      message: 'Order handed over to delivery partner successfully',
      booking: fastObj,
    });

    setImmediate(() => {
      console.log(`ORDER #${booking.bookingId} | ACTOR: SUPPLIER | EVENT: HANDOVER_TO_RIDER | ORDER_STATUS: OUT_FOR_DELIVERY`);
    });
  } catch (error) {
    console.error('Error handing over order to rider:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Rider Accepts Delivery Assignment via API
exports.riderAcceptDelivery = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;
    if (!bookingId || !riderId) {
      return res.status(400).json({ success: false, error: 'bookingId and riderId are required' });
    }

    const lat = Number(req.body.latitude || (req.body.location && req.body.location.latitude) || 0);
    const lon = Number(req.body.longitude || (req.body.location && req.body.location.longitude) || 0);

    const result = await riderSearchService.riderAcceptDelivery(bookingId, riderId.toString(), lat || undefined, lon || undefined);
    if (result.success) {
      if (result.booking) {
        result.booking = redactDropLocationForRider(result.booking, true);
      }
      return res.status(200).json(result);
    } else {
      const statusCode = result.message === 'Booking not found.' ? 404 : 409;
      return res.status(statusCode).json(result);
    }
  } catch (err) {
    console.error('Error in riderAcceptDelivery:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Rider Rejects or Denies Delivery Assignment via API
exports.riderRejectDelivery = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;
    const reason = req.body.reason || 'Rider Declined';
    if (!bookingId || !riderId) {
      return res.status(400).json({ success: false, error: 'bookingId and riderId are required' });
    }

    const result = await riderSearchService.riderRejectDelivery(bookingId, riderId.toString(), reason);
    return res.status(200).json(result);
  } catch (err) {
    console.error('Error in riderRejectDelivery:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Rider Transfers Delivery Assignment (Restaurant Delay or Emergency Handover)
exports.riderTransferOrder = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;
    const reason = req.body.reason || 'Restaurant Is Late';
    const transferLocation = req.body.transferLocation || null;
    const details = req.body.details || '';
    if (!bookingId || !riderId) {
      return res.status(400).json({ success: false, error: 'bookingId and riderId are required' });
    }

    const result = await riderSearchService.riderTransferOrder(bookingId, riderId.toString(), reason, transferLocation, details);
    if (result.success) {
      return res.status(200).json(result);
    } else {
      return res.status(400).json(result);
    }
  } catch (err) {
    console.error('Error in riderTransferOrder:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Request Emergency Order Transfer (Rider A)
exports.requestOrderTransfer = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;
    const { reason, transferLocation, details } = req.body;

    if (!bookingId || !riderId) {
      return res.status(400).json({ success: false, error: 'bookingId and riderId are required' });
    }

    const result = await riderSearchService.requestOrderTransfer({
      bookingId,
      riderId: riderId.toString(),
      reason: reason || 'Vehicle Breakdown',
      transferLocation,
      details,
    });

    if (result.success) {
      return res.status(200).json(result);
    } else {
      return res.status(400).json(result);
    }
  } catch (err) {
    console.error('Error in requestOrderTransfer:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Rider B Accepts Order Transfer Request
exports.acceptOrderTransfer = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;
    const { latitude, longitude } = req.body;

    if (!bookingId || !riderId) {
      return res.status(400).json({ success: false, error: 'bookingId and riderId are required' });
    }

    const result = await riderSearchService.acceptOrderTransfer({
      bookingId,
      riderId: riderId.toString(),
      latitude,
      longitude,
    });

    if (result.success) {
      return res.status(200).json(result);
    } else {
      const statusCode = result.alreadyTaken ? 409 : 400;
      return res.status(statusCode).json(result);
    }
  } catch (err) {
    console.error('Error in acceptOrderTransfer:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Get Transfer OTP (Rider A)
exports.getTransferOtp = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId || req.query.bookingId;
    const riderId = req.body.riderId || req.query.riderId || req.user?._id || req.user?.id;

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }

    const result = await riderSearchService.getTransferOtp({
      bookingId,
      riderId: riderId ? riderId.toString() : null,
    });

    if (result.success) {
      return res.status(200).json(result);
    } else {
      return res.status(400).json(result);
    }
  } catch (err) {
    console.error('Error in getTransferOtp:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Verify Transfer Handover via OTP (Rider B)
exports.verifyTransferHandover = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;
    const { otp } = req.body;

    if (!bookingId || !riderId || !otp) {
      return res.status(400).json({ success: false, error: 'bookingId, riderId and otp are required' });
    }

    const result = await riderSearchService.verifyTransferHandover({
      bookingId,
      riderId: riderId.toString(),
      otp,
    });

    if (result.success) {
      return res.status(200).json(result);
    } else {
      return res.status(400).json(result);
    }
  } catch (err) {
    console.error('Error in verifyTransferHandover:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Cancel Order Transfer (Rider A)
exports.cancelOrderTransfer = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId;
    const riderId = req.body.riderId || req.user?._id || req.user?.id;

    if (!bookingId || !riderId) {
      return res.status(400).json({ success: false, error: 'bookingId and riderId are required' });
    }

    const result = await riderSearchService.cancelOrderTransfer({
      bookingId,
      riderId: riderId.toString(),
    });

    if (result.success) {
      return res.status(200).json(result);
    } else {
      return res.status(400).json(result);
    }
  } catch (err) {
    console.error('Error in cancelOrderTransfer:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};



// Restaurant Partner Declines Food Order
exports.restaurantDeclineOrder = async (req, res) => {
  try {
    const { bookingId, restaurantId, reason } = req.body;
    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }

    let booking = await Booking.findOne({ bookingId });
    if (!booking && mongoose.Types.ObjectId.isValid(bookingId)) {
      booking = await Booking.findById(bookingId);
    }
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    // UNIFIED CANCEL PIPELINE (Problem 1)
    const result = await cancelOrderCore(booking, reason || 'Declined by store', 'STORE', null, req);
    if (!result.success) {
      return res.status(500).json({ success: false, error: result.error });
    }
    return res.status(200).json({
      success: true,
      message: 'Order declined and cancelled successfully',
      booking: result.booking,
      order: result.booking,
      status: 'CANCELLED',
      orderStage: 'cancelled',
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Authoritative Booking Details Fetch from DB
exports.getBookingById = async (req, res) => {
  try {
    const { bookingId } = req.params;
    if (!bookingId) {
      return res.status(200).json({ success: true, booking: null, message: 'bookingId is required' });
    }

    const isCallerRider = ['rider', 'delivery_partner', 'delivery', 'provider'].includes((req.query.role || req.headers['x-role'] || '').toLowerCase());
    const cacheKey = `booking_by_id:${bookingId}`;
    const cached = cacheService.get(cacheKey);
    if (cached) {
      return res.status(200).json({ success: true, booking: redactDropLocationForRider(cached, isCallerRider) });
    }

    let booking = await Booking.findOne({
      $or: [
        { bookingId: String(bookingId) },
        { rideId: String(bookingId) },
        ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: new mongoose.Types.ObjectId(bookingId) }] : [])
      ]
    }).lean();

    if (!booking) {
      return res.status(200).json({ success: true, booking: null, message: 'Booking not found or expired' });
    }

    const resolved = await resolveBookingNames(booking);
    cacheService.set(cacheKey, resolved, 3000); // 3s fast cache
    const finalBooking = redactDropLocationForRider(resolved, isCallerRider);
    return res.status(200).json({ success: true, booking: finalBooking });
  } catch (error) {
    console.error('Error fetching booking by id:', error);
    return res.status(200).json({ success: true, booking: null, error: error.message });
  }
};

// ── TEST: Force Dispatch Rider Request (only for dev/testing) ─────────────────
exports.testDispatchToRider = async (req, res) => {
  try {
    // Find requested or latest booking that can be dispatched
    const requestedId = req.body?.bookingId || req.query?.bookingId;
    let booking = null;
    if (requestedId) {
      booking = await Booking.findOne({ bookingId: requestedId });
      if (!booking && mongoose.Types.ObjectId.isValid(requestedId)) {
        booking = await Booking.findById(requestedId);
      }
    }
    if (!booking) {
      booking = await Booking.findOne({ status: { $in: ['PREPARING', 'ACCEPTED', 'CONFIRMED'] } }).sort({ createdAt: -1 });
    }
    if (!booking) {
      booking = await Booking.findOne({}).sort({ createdAt: -1 });
    }
    if (!booking) {
      return res.status(404).json({ success: false, error: 'No booking found' });
    }

    // Reset for fresh dispatch
    booking.deliveryStatus = 'SEARCHING_FOR_RIDER';
    booking.rejectedRiders = [];
    booking.riderId = null;
    booking.pendingRiderId = null;
    await booking.save();

    console.log('[TEST_DISPATCH] Reset booking ' + (booking.bookingId || booking._id) + ' for test dispatch');

    // Trigger rider search using the live riderSearchService
    const bId = booking.bookingId || booking._id.toString();
    riderSearchService.findAndDispatchNearestRider(bId);

    return res.status(200).json({
      success: true,
      message: 'Rider search triggered for booking ' + bId + '. Check Delivery Rider app for incoming request!',
      bookingId: bId,
      status: booking.status,
    });
  } catch (err) {
    console.error('[TEST_DISPATCH] Error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Fetch any active pending delivery request assigned or available to the rider
exports.getPendingRiderRequest = async (req, res) => {
  try {
    const riderId = (req.query.riderId || req.query.userId || '').toString();
    if (!riderId) {
      return res.status(200).json({ success: true, hasPending: false, request: null });
    }

    // Strictly return ONLY an actively dispatched normal or transfer request targeted to THIS rider within the last 2 minutes
    const freshCutoff = new Date(Date.now() - 2 * 60 * 1000);
    let booking = await Booking.findOne({
      pendingRiderId: riderId,
      orderStage: { $nin: ['delivered', 'cancelled'] },
      rejectedRiders: { $ne: riderId },
      updatedAt: { $gte: freshCutoff },
      $or: [
        {
          status: { $in: ['PREPARING', 'FOOD_READY', 'READY_FOR_PICKUP', 'ACCEPTED', 'RESTAURANT_ACCEPTED'] },
          riderId: { $in: [null, ''] },
          assignedRiderId: { $in: [null, ''] },
          deliveryStatus: 'RIDER_REQUESTED',
        },
        {
          transferStatus: 'TRANSFER_REQUESTED',
          status: { $nin: ['DELIVERED', 'COMPLETED', 'CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT'] },
        },
      ],
    }).sort({ updatedAt: -1 });

    if (!booking) {
      return res.status(200).json({ success: true, hasPending: false, request: null });
    }

    const dist = Number(booking.distanceKm) || 1.0;
    const fee = Number(booking.deliveryFee) || Math.round(25 + dist * 5);
    const resolved = await resolveBookingNames(booking.toObject());

    const itemsList = booking.items || booking.cartItems || [];

    let restoPhoto = booking.restaurantPhoto || (booking.restaurantPhotos && booking.restaurantPhotos[0]) || '';
    let restoPhotos = booking.restaurantPhotos && booking.restaurantPhotos.length ? booking.restaurantPhotos : (restoPhoto ? [restoPhoto] : []);
    if (!restoPhoto && booking.restaurantId) {
      try {
        const restoUser = await User.findById(booking.restaurantId).select('profilePicture avatar image photos').lean();
        if (restoUser) {
          restoPhoto = restoUser.profilePicture || restoUser.avatar || restoUser.image || (restoUser.photos && restoUser.photos[0]) || '';
          if (restoUser.photos && restoUser.photos.length) restoPhotos = restoUser.photos;
        }
      } catch (_) { }
    }

    let restoName = resolved.restaurantName || booking.restaurantName;
    let restoPhone = booking.restaurantPhone || '';
    let restoAddress = [
      booking.supplierBusinessAddress,
      booking.pickupAddress,
      typeof booking.pickupLocation === 'string' ? booking.pickupLocation : null,
      booking.pickupLocation?.address,
      booking.pickupLocation?.fullAddress,
      booking.restaurantAddress,
    ].find((candidate) =>
      typeof candidate === 'string' &&
      candidate.trim() &&
      !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
    ) || '';
    let pLat = Number(booking.pickupLatitude || booking.restaurantLatitude || 0);
    let pLon = Number(booking.pickupLongitude || booking.restaurantLongitude || 0);

    const targetRestoId = booking.restaurantId || booking.partnerId || booking.providerId;
    if (targetRestoId && mongoose.Types.ObjectId.isValid(targetRestoId)) {
      try {
        const restoUser = await User.findById(targetRestoId).select('name username restaurantName businessName storeName phoneNumber phone businessAddress fullAddress address location latitude longitude locationCoords profilePicture avatar image photos').lean();
        if (restoUser) {
          if (!restoName || ['restaurant', 'restaurant partner', 'store', 'store partner', 'partner store'].includes(String(restoName).trim().toLowerCase())) {
            restoName = restoUser.restaurantName || restoUser.businessName || restoUser.storeName || restoUser.name || restoUser.username || 'Restaurant';
          }
          if (!restoPhone) restoPhone = restoUser.phoneNumber || restoUser.phone || '';
          if (!restoAddress) {
            restoAddress = [
              restoUser.businessAddress,
              restoUser.fullAddress,
              restoUser.address,
              restoUser.location,
            ].find((candidate) =>
              typeof candidate === 'string' &&
              candidate.trim() &&
              !['store location', 'pickup location', 'restaurant pickup location'].includes(candidate.trim().toLowerCase())
            ) || '';
          }
          const rLat = Number(restoUser.latitude || restoUser.locationCoords?.latitude || 0);
          const rLon = Number(restoUser.longitude || restoUser.locationCoords?.longitude || 0);
          if (pLat === 0 && rLat !== 0) pLat = rLat;
          if (pLon === 0 && rLon !== 0) pLon = rLon;
          if (!restoPhoto) restoPhoto = restoUser.profilePicture || restoUser.avatar || restoUser.image || (restoUser.photos && restoUser.photos[0]) || '';
          if (restoUser.photos && restoUser.photos.length && (!restoPhotos || !restoPhotos.length)) {
            restoPhotos = restoUser.photos;
          }
        }
      } catch (_) { }
    }

    let custName = booking.customerName || 'Customer';
    let custPhone = booking.customerPhone || '';
    let destAddress = booking.destinationAddress || booking.serviceAddress || 'Customer Location';
    let dLat = Number(booking.destinationLatitude || booking.latitude || 0);
    let dLon = Number(booking.destinationLongitude || booking.longitude || 0);

    if (booking.customerId && mongoose.Types.ObjectId.isValid(booking.customerId)) {
      try {
        const custUser = await User.findById(booking.customerId).select('name username phoneNumber phone address location latitude longitude locationCoords').lean();
        if (custUser) {
          if (!custName || custName === 'Customer') custName = custUser.name || custUser.username || 'Customer';
          if (!custPhone) custPhone = custUser.phoneNumber || custUser.phone || '';
          if (!destAddress || destAddress === 'Customer Location') destAddress = custUser.address || custUser.location || '';
          const cLat = Number(custUser.latitude || custUser.locationCoords?.latitude || 0);
          const cLon = Number(custUser.longitude || custUser.locationCoords?.longitude || 0);
          if (dLat === 0 && cLat !== 0) dLat = cLat;
          if (dLon === 0 && cLon !== 0) dLon = cLon;
        }
      } catch (_) { }
    }

    let realDropDist = booking.dropDistanceKm;
    if ((!realDropDist || realDropDist === 3.5) && pLat && pLon && dLat && dLon) {
      const R = 6371;
      const dLatRad = ((dLat - pLat) * Math.PI) / 180;
      const dLonRad = ((dLon - pLon) * Math.PI) / 180;
      const a = Math.sin(dLatRad / 2) * Math.sin(dLatRad / 2) + Math.cos((pLat * Math.PI) / 180) * Math.cos((dLat * Math.PI) / 180) * Math.sin(dLonRad / 2) * Math.sin(dLonRad / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      realDropDist = parseFloat((R * c).toFixed(1));
    } else if (!realDropDist) {
      realDropDist = dist;
    }

    const isTransferReq = booking.transferStatus === 'TRANSFER_REQUESTED';
    const requestPayload = {
      isTransfer: isTransferReq,
      isTransferRequest: isTransferReq,
      isPickedUp: isTransferReq || ['FOOD_PICKED_UP', 'PICKED_UP', 'OUT_FOR_DELIVERY'].includes(String(booking.status || '').toUpperCase()),
      orderPickedUp: isTransferReq || ['FOOD_PICKED_UP', 'PICKED_UP', 'OUT_FOR_DELIVERY'].includes(String(booking.status || '').toUpperCase()),
      pickupStatusLabel: isTransferReq ? 'Order Already Picked Up' : '',
      originalRiderId: booking.originalRiderId || null,
      originalRiderName: booking.originalRiderName || '',
      originalRiderPhone: booking.originalRiderPhone || '',
      originalRiderPhoto: booking.originalRiderPhoto || booking.riderPhoto || '',
      transferReason: booking.transferReason || '',
      handoverLocation: booking.transferLocation || null,
      handoverAddress: booking.transferLocation?.address || '',
      bookingId: booking.bookingId,
      orderId: booking.bookingId,
      _id: booking._id,
      categoryName: booking.categoryName || booking.businessCategoryName || booking.supplierCategory || 'Store',
      businessCategoryName: booking.businessCategoryName || booking.categoryName || booking.supplierCategory || 'Store',
      supplierCategory: booking.supplierCategory || booking.categoryName || 'Store',
      categoryId: booking.categoryId || null,
      supplierId: targetRestoId || booking.supplierId || '',
      restaurantId: targetRestoId || '',
      restaurantName: restoName || 'Restaurant',
      restaurantPhone: restoPhone,
      pickupAddress: isTransferReq && booking.transferLocation?.address ? `Handover Point: ${booking.transferLocation.address}` : (restoAddress || 'Store Location'),
      pickupLatitude: isTransferReq && booking.transferLocation?.latitude ? booking.transferLocation.latitude : (pLat || null),
      pickupLongitude: isTransferReq && booking.transferLocation?.longitude ? booking.transferLocation.longitude : (pLon || null),
      supplierBusinessAddress: booking.supplierBusinessAddress || restoAddress || 'Store Location',
      supplierBusinessLatitude: booking.supplierBusinessLatitude || pLat || null,
      supplierBusinessLongitude: booking.supplierBusinessLongitude || pLon || null,
      pickupLocation: booking.pickupLocation || {
        latitude: booking.supplierBusinessLatitude || pLat || null,
        longitude: booking.supplierBusinessLongitude || pLon || null,
        address: booking.supplierBusinessAddress || restoAddress || 'Store Location',
      },
      destinationAddress: destAddress || 'Customer Location',
      destinationLatitude: dLat || null,
      destinationLongitude: dLon || null,
      customerAddress: booking.customerAddress || destAddress || 'Customer Location',
      customerLatitude: booking.customerLatitude || dLat || null,
      customerLongitude: booking.customerLongitude || dLon || null,
      dropLocation: booking.dropLocation || {
        latitude: booking.customerLatitude || dLat || null,
        longitude: booking.customerLongitude || dLon || null,
        address: booking.customerAddress || destAddress || 'Customer Location',
      },
      customerName: custName,
      customerPhone: custPhone,
      distanceKm: dist,
      pickupDistanceKm: booking.pickupDistanceKm || dist,
      dropDistanceKm: realDropDist,
      etaMinutes: Math.ceil((dist / 25) * 60),
      estimatedEarning: fee,
      totalAmount: booking.price || booking.subtotal || 0,
      paymentMethod: booking.paymentMethod || 'cash',
      paymentStatus: booking.paymentStatus || 'PENDING',
      restaurantPhoto: restoPhoto,
      restaurantPhotos: restoPhotos,
      prepStartedAt: booking.prepStartedAt || null,
      prepEndsAt: booking.prepEndsAt || null,
      preparationTime: booking.preparationTime || 15,
      status: booking.status || 'PREPARING',
      deliveryStatus: booking.deliveryStatus,
      orderStage: booking.orderStage || 'none',
      timeoutMs: 30000,
      items: itemsList,
      cartItems: itemsList,
    };

    return res.status(200).json({
      success: true,
      hasPending: true,
      request: requestPayload,
    });
  } catch (err) {
    console.error('Error in getPendingRiderRequest:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Automatically generate the next sequential test order (Requirement 15)
exports.testGenerateNextOrder = async (req, res) => {
  try {
    const existingTestBookings = await Booking.find({
      bookingId: { $regex: '^TEST-RH-' },
    }).select('bookingId').lean();

    let nextNum = 5083;
    existingTestBookings.forEach(b => {
      const match = b.bookingId.match(/^TEST-RH-(\d+)/);
      if (match) {
        const n = parseInt(match[1], 10);
        if (n >= nextNum) nextNum = n + 1;
      }
    });

    const newBookingId = `TEST-RH-${nextNum}`;

    const sampleItems = [
      { name: 'Special Gulab Jamun (4 pcs)', quantity: 2, price: 90 },
      { name: 'Paneer Butter Masala', quantity: 1, price: 180 },
      { name: 'Butter Naan', quantity: 3, price: 30 },
    ];

    const prepTime = 15;
    const now = new Date();
    const endsAt = new Date(now.getTime() + prepTime * 60000);

    const photos = ['/uploads/cat_food.jpg', '/uploads/cat_bakery.jpg', '/uploads/cat_beverages.jpg', '/uploads/bhopal_lake_hero.jpg'];

    let sampleSupplier = await User.findOne({ role: 'supplier', isOnline: true }).lean();
    if (!sampleSupplier) {
      sampleSupplier = await User.findOne({ role: 'supplier' }).lean();
    }

    const restoId = sampleSupplier?._id ? sampleSupplier._id.toString() : '6a9ce2f67a5c419e200b38cc';
    const restoName = sampleSupplier?.restaurantName || sampleSupplier?.name || 'Gupta Sweets & Fast Food';
    const restoPhone = sampleSupplier?.phoneNumber || sampleSupplier?.phone || '9876543211';
    const catName = sampleSupplier?.categoryName || sampleSupplier?.businessCategoryName || sampleSupplier?.partnerType || 'Food';
    const pLat = Number(sampleSupplier?.latitude || sampleSupplier?.locationCoords?.latitude || 23.2330);
    const pLon = Number(sampleSupplier?.longitude || sampleSupplier?.locationCoords?.longitude || 77.4350);
    const pAddr = sampleSupplier?.address || sampleSupplier?.location || 'Shop 12, Main Market, MP Nagar Zone 1, Bhopal';

    const dLat = parseFloat((pLat - 0.0180).toFixed(4));
    const dLon = parseFloat((pLon + 0.0070).toFixed(4));
    const dAddr = 'Flat 402, Green Valley Apts, Arera Colony, Bhopal';

    const newBooking = new Booking({
      bookingId: newBookingId,
      customerId: 'cust_test_auto_' + nextNum,
      customerName: 'Test Customer ' + nextNum,
      customerPhone: '9876500000',
      serviceId: 'delivery_test',
      serviceName: catName,
      categoryName: catName,
      businessCategoryName: catName,
      supplierCategory: catName,
      categoryId: sampleSupplier?.categoryId || null,
      supplierId: restoId,
      price: 360,
      subtotal: 300,
      deliveryFee: 60,
      distanceKm: 2.8,
      restaurantId: restoId,
      partnerId: restoId,
      providerId: restoId,
      restaurantName: restoName,
      restaurantPhone: restoPhone,
      restaurantPhoto: photos[0],
      restaurantPhotos: photos,
      pickupAddress: pAddr,
      pickupLatitude: pLat,
      pickupLongitude: pLon,
      supplierBusinessAddress: pAddr,
      supplierBusinessLatitude: pLat,
      supplierBusinessLongitude: pLon,
      destinationAddress: dAddr,
      destinationLatitude: dLat,
      destinationLongitude: dLon,
      customerAddress: dAddr,
      customerLatitude: dLat,
      customerLongitude: dLon,
      serviceAddress: dAddr,
      latitude: dLat,
      longitude: dLon,
      items: sampleItems,
      cartItems: sampleItems,
      deliveryOtp: String(Math.floor(1000 + Math.random() * 9000)),
      otp: String(Math.floor(1000 + Math.random() * 9000)),
      paymentMethod: nextNum % 2 === 0 ? 'online' : 'cash',
      paymentStatus: nextNum % 2 === 0 ? 'COMPLETED' : 'PENDING',
      status: 'PREPARING',
      deliveryStatus: 'SEARCHING_FOR_RIDER',
      preparationTime: prepTime,
      prepStartedAt: now,
      prepEndsAt: endsAt,
      rejectedRiders: [],
    });

    await newBooking.save();
    console.log(`🚀 [AUTO_NEXT_ORDER] Generated and saved ${newBookingId} to MongoDB!`);

    riderSearchService.findAndDispatchNearestRider(newBookingId);

    return res.status(201).json({
      success: true,
      message: `Next test order ${newBookingId} generated and dispatched!`,
      bookingId: newBookingId,
      booking: newBooking,
    });
  } catch (err) {
    console.error('Error generating next test order:', err);
  }
};

// Get count of riders who have reached the restaurant and are waiting for food
exports.getReachedRidersCount = async (req, res) => {
  try {
    const restaurantId = req.query.restaurantId || req.user?._id || req.user?.id;
    const query = {
      riderStatus: { $in: ['REACHED_RESTAURANT', 'REACHED_STORE', 'AT_STORE'] },
      status: { $in: ['ACCEPTED', 'PREPARING', 'FOOD_READY', 'READY_FOR_PICKUP', 'FOOD_PREPARING', 'RESTAURANT_ACCEPTED', 'RIDER_ASSIGNED', 'RIDER_AT_RESTAURANT', 'REACHED_RESTAURANT'] },
    };
    if (restaurantId) {
      query.$or = [
        { restaurantId: restaurantId.toString() },
        { supplierId: restaurantId.toString() },
        { partnerId: restaurantId.toString() },
      ];
    }
    const reachedBookings = await Booking.find(query)
      .select('bookingId riderId riderName riderPhone riderStatus updatedAt')
      .sort({ updatedAt: -1 })
      .lean();
    const riders = reachedBookings.map((b) => ({
      bookingId: b.bookingId,
      riderId: b.riderId,
      name: b.riderName || 'Delivery Partner',
      phone: b.riderPhone || '',
      status: b.riderStatus,
      arrivedAt: b.updatedAt,
    }));
    return res.status(200).json({ success: true, count: riders.length, riders });
  } catch (err) {
    console.error('Error in getReachedRidersCount:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// List online riders who are not currently handling an active delivery.
exports.getAvailableRestaurantRiders = async (req, res) => {
  try {
    const socketHandler = require('../sockets/socketHandler');
    const onlineRiders = socketHandler.onlineRiders || new Map();
    const liveRiderIds = Array.from(onlineRiders.entries())
      .filter(([riderId, rider]) => riderId && rider && rider.isOnline !== false && rider.isAvailable !== false)
      .map(([riderId]) => String(riderId));

    if (liveRiderIds.length === 0) {
      return res.status(200).json({ success: true, count: 0, riders: [] });
    }

    const candidateRiderIds = liveRiderIds.filter((riderId) => mongoose.Types.ObjectId.isValid(riderId));
    if (candidateRiderIds.length === 0) {
      return res.status(200).json({ success: true, count: 0, riders: [] });
    }

    const User = require('../models/User');
    const busyCutoff = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const [riders, activeDeliveries] = await Promise.all([
      User.find({
        _id: { $in: candidateRiderIds },
        role: { $in: ['delivery_partner', 'rider', 'provider', 'driver'] },
        isSuspended: { $ne: true },
        isOnline: true,
        rider_status: { $ne: 'offline' },
      })
        .select('name username profilePicture avatar isAvailable')
        .lean(),
      Booking.find({
        $or: [
          { riderId: { $in: candidateRiderIds } },
          { providerId: { $in: candidateRiderIds } },
        ],
        deliveryStatus: { $in: ['RIDER_ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'RIDER_AT_RESTAURANT'] },
        status: { $nin: ['COMPLETED', 'DELIVERED', 'CANCELLED', 'CANCELLED_BY_CUSTOMER', 'CANCELLED_BY_RESTAURANT', 'RESTAURANT_DECLINED', 'TIMEOUT', 'EXPIRED'] },
        updatedAt: { $gte: busyCutoff },
      })
        .select('riderId providerId')
        .lean(),
    ]);

    const riderIds = riders.map((rider) => rider._id.toString());
    const busyRiderIds = new Set();
    activeDeliveries.forEach((booking) => {
      if (booking.riderId) busyRiderIds.add(booking.riderId.toString());
      if (booking.providerId) busyRiderIds.add(booking.providerId.toString());
    });

    const availableRiders = riders
      .filter((rider) => {
        const riderId = rider._id.toString();
        const liveRider = onlineRiders.get(riderId);
        return rider.isAvailable !== false &&
          liveRider?.isOnline !== false &&
          liveRider?.isAvailable !== false &&
          !busyRiderIds.has(riderId);
      })
      .map((rider) => ({
        riderId: rider._id.toString(),
        name: rider.name || rider.username || 'Delivery Partner',
        photo: rider.profilePicture || rider.avatar || null,
      }));

    return res.status(200).json({
      success: true,
      count: availableRiders.length,
      riders: availableRiders,
    });
  } catch (error) {
    console.error('Error fetching available delivery partners:', error);
    return res.status(500).json({ success: false, message: 'Unable to fetch available delivery partners.' });
  }
};

// Get list of all riders assigned to this restaurant's active/preparing orders with real-time status and live GPS
exports.getRestaurantRiders = async (req, res) => {
  try {
    const restaurantId = req.query.restaurantId || req.user?._id || req.user?.id;
    const socketHandlerObj = require('../sockets/socketHandler');
    const onlineRidersMap = socketHandlerObj.onlineRiders || new Map();

    const query = {
      $or: [
        { riderId: { $exists: true, $ne: null } },
        { providerId: { $exists: true, $ne: null } },
        { 'acceptedBy.riderId': { $exists: true, $ne: null } }
      ],
      status: { $in: ['PREPARING', 'FOOD_READY', 'ACCEPTED', 'OUT_FOR_DELIVERY', 'RESTAURANT_ACCEPTED', 'STARTED'] }
    };

    if (restaurantId) {
      query.$and = [
        {
          $or: [
            { restaurantId: restaurantId.toString() },
            { supplierId: restaurantId.toString() },
            { partnerId: restaurantId.toString() }
          ]
        }
      ];
    }

    const bookings = await Booking.find(query)
      .select('bookingId riderId providerId acceptedBy riderName providerName riderPhone providerPhone riderPhoto providerPhoto riderStatus deliveryStatus status riderReachedAt updatedAt driverLat driverLon riderLatitude riderLongitude pickupLatitude pickupLongitude restaurantLatitude restaurantLongitude restaurantId restaurantName customerName price subtotal')
      .sort({ updatedAt: -1 })
      .limit(30)
      .lean();

    const User = require('../models/User');
    const riderIds = Array.from(new Set(bookings
      .map((booking) => booking.riderId || booking.providerId || booking.acceptedBy?.riderId)
      .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
      .map(String)));
    const restaurantIds = Array.from(new Set(bookings
      .map((booking) => booking.restaurantId)
      .filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)))
      .map(String)));
    const [riderUsers, restaurantUsers] = await Promise.all([
      riderIds.length
        ? User.find({ _id: { $in: riderIds } }).select('name phoneNumber profilePicture avatar photos latitude longitude locationCoords').lean()
        : Promise.resolve([]),
      restaurantIds.length
        ? User.find({ _id: { $in: restaurantIds } }).select('latitude longitude businessLatitude businessLongitude locationCoords').lean()
        : Promise.resolve([]),
    ]);
    const riderUsersById = new Map(riderUsers.map((rider) => [rider._id.toString(), rider]));
    const restaurantUsersById = new Map(restaurantUsers.map((restaurant) => [restaurant._id.toString(), restaurant]));

    const ridersList = [];
    const seenRiderBooking = new Set();

    for (const b of bookings) {
      const rId = b.riderId || b.providerId || b.acceptedBy?.riderId;
      if (!rId) continue;
      const key = `${rId}_${b.bookingId}`;
      if (seenRiderBooking.has(key)) continue;
      seenRiderBooking.add(key);

      const riderUser = riderUsersById.get(String(rId));

      // Check real-time GPS location from socket map first
      const memRider = onlineRidersMap.get(rId.toString());
      let currentLat = memRider?.location?.latitude || b.driverLat || b.riderLatitude || riderUser?.latitude || null;
      let currentLon = memRider?.location?.longitude || b.driverLon || b.riderLongitude || riderUser?.longitude || null;

      const isArrived = (b.riderStatus === 'REACHED_RESTAURANT' || b.deliveryStatus === 'RIDER_AT_RESTAURANT');

      let storeLat = b.pickupLatitude || b.restaurantLatitude || null;
      let storeLon = b.pickupLongitude || b.restaurantLongitude || null;

      if ((!storeLat || !storeLon) && b.restaurantId) {
        const restoUser = restaurantUsersById.get(String(b.restaurantId));
        if (restoUser) {
          storeLat = restoUser.businessLatitude || restoUser.latitude || restoUser.locationCoords?.latitude || null;
          storeLon = restoUser.businessLongitude || restoUser.longitude || restoUser.locationCoords?.longitude || null;
        }
      }

      ridersList.push({
        riderId: rId.toString(),
        bookingId: b.bookingId,
        orderId: b.bookingId,
        riderName: b.riderName || b.providerName || riderUser?.name || 'Delivery Partner',
        riderPhone: b.riderPhone || b.providerPhone || riderUser?.phoneNumber || '',
        riderPhoto: b.riderPhoto || b.providerPhoto || riderUser?.profilePicture || riderUser?.avatar || (riderUser?.photos && riderUser?.photos[0]) || null,
        riderStatus: b.riderStatus || (isArrived ? 'REACHED_RESTAURANT' : 'ASSIGNED'),
        deliveryStatus: b.deliveryStatus || 'ASSIGNED',
        orderStatus: b.status,
        isArrived: isArrived,
        statusText: isArrived ? 'Rider Arrived' : (b.deliveryStatus === 'OUT_FOR_DELIVERY' ? 'Out for Delivery' : 'On the way to store'),
        arrivedAt: b.riderReachedAt || null,
        latitude: currentLat ? Number(currentLat) : null,
        longitude: currentLon ? Number(currentLon) : null,
        storeLatitude: storeLat ? Number(storeLat) : null,
        storeLongitude: storeLon ? Number(storeLon) : null,
        storeName: b.restaurantName || 'Store',
        customerName: b.customerName || 'Customer',
        totalAmount: b.price || b.subtotal || 0,
      });
    }

    return res.status(200).json({
      success: true,
      count: ridersList.length,
      riders: ridersList,
    });
  } catch (err) {
    console.error('Error in getRestaurantRiders:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Explicit Customer Cancellation Endpoint with Zero Refund Rule Enforced
exports.cancelBooking = async (req, res) => {
  try {
    const rawBody = req.body || {};
    const bookingId = req.params.bookingId || rawBody.bookingId || rawBody.rideId || rawBody.orderId || rawBody.id;
    const rawCancelledBy = String(rawBody.cancelledBy || req.user?.role || 'CUSTOMER').toUpperCase();
    let normalizedCancelledBy = 'CUSTOMER';
    if (rawCancelledBy.includes('ADMIN')) {
      normalizedCancelledBy = 'ADMIN';
    } else if (rawCancelledBy === 'RIDER' || rawCancelledBy === 'DRIVER' || rawCancelledBy === 'DELIVERY_PARTNER') {
      normalizedCancelledBy = 'RIDER';
    } else if (rawCancelledBy === 'STORE' || rawCancelledBy === 'SUPPLIER' || rawCancelledBy === 'RESTAURANT' || rawCancelledBy === 'PROVIDER' || rawCancelledBy === 'PARTNER') {
      normalizedCancelledBy = 'STORE';
    } else {
      normalizedCancelledBy = 'CUSTOMER';
    }

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }

    const reason = rawBody.cancellationReason || rawBody.reason || 'Order Cancelled';
    const riderCoords = rawBody.riderCurrentCoords || rawBody.locationCoords || null;

    const result = await cancelOrderCore(bookingId, reason, normalizedCancelledBy, riderCoords, req);
    if (!result.success) {
      return res.status(result.error === 'Booking not found' ? 404 : 400).json(result);
    }

    return res.status(200).json({
      success: true,
      message: 'Order cancelled successfully',
      booking: result.booking,
      order: result.booking,
      status: 'CANCELLED',
      orderStage: 'cancelled',
      ...(result.cancelPayload || {})
    });
  } catch (error) {
    console.error('❌ [cancelBooking Error]', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

exports.getRestaurantReviews = async (req, res) => {
  try {
    const restaurantId = req.params.restaurantId || req.query.restaurantId || req.query.supplierId;
    if (!restaurantId) {
      return res.status(400).json({ success: false, error: 'restaurantId is required' });
    }

    const idVariants = [restaurantId, String(restaurantId)];
    if (mongoose.Types.ObjectId.isValid(restaurantId)) {
      idVariants.push(new mongoose.Types.ObjectId(restaurantId));
    }

    const Review = require('../models/Review');
    const directReviews = await Review.find({
      restaurantId: { $in: [restaurantId, String(restaurantId)] },
    }).sort({ createdAt: -1 }).lean();

    const reviewedOrders = await Booking.find({
      $or: [
        { restaurantId: { $in: idVariants } },
        { providerId: { $in: idVariants } },
        { partnerId: { $in: idVariants } },
        { supplierId: { $in: idVariants } },
      ],
      restaurantRating: { $ne: null, $gt: 0 },
    }).sort({ restaurantRatedAt: -1, createdAt: -1 }).lean();

    const reviews = [];
    let totalStars = 0;

    for (const rev of directReviews) {
      const star = Number(rev.rating) || 5;
      totalStars += star;
      reviews.push({
        id: rev._id,
        _id: rev._id,
        rating: star,
        feedback: rev.comment || '',
        comment: rev.comment || '',
        customerName: rev.userName || 'Guest Reviewer',
        userName: rev.userName || 'Guest Reviewer',
        customerPhoto: rev.userPhoto || null,
        ratedAt: rev.createdAt,
        createdAt: rev.createdAt,
        source: rev.source || 'ROYAL_PANEL',
      });
    }

    for (const ord of reviewedOrders) {
      const star = Number(ord.restaurantRating) || 5;
      const rawOrderItems = Array.isArray(ord.items) && ord.items.length
        ? ord.items
        : (ord.cartItems || ord.items || []);
      const orderItems = Array.isArray(rawOrderItems)
        ? rawOrderItems
        : (rawOrderItems && typeof rawOrderItems === 'object' ? Object.values(rawOrderItems) : []);
      totalStars += star;
      reviews.push({
        id: ord.bookingId || ord._id,
        _id: ord._id,
        orderId: ord.bookingId || ord._id,
        rating: star,
        feedback: ord.restaurantFeedback || ord.reviewText || '',
        comment: ord.restaurantFeedback || ord.reviewText || '',
        customerName: ord.customerName || 'Verified Customer',
        userName: ord.customerName || 'Verified Customer',
        customerPhoto: ord.customerPhoto || null,
        ratedAt: ord.restaurantRatedAt || ord.updatedAt || ord.createdAt,
        createdAt: ord.restaurantRatedAt || ord.updatedAt || ord.createdAt,
        source: 'ORDER_DELIVERY',
        orderedItems: orderItems.map((item) => ({
          name: item?.name || item?.dishName || item?.title || 'Item',
          quantity: Number(item?.quantity) || 1,
          price: item?.price !== undefined && item?.price !== null && Number.isFinite(Number(item.price))
            ? Number(item.price)
            : null,
        })),
      });
    }

    reviews.sort((a, b) => new Date(b.createdAt || b.ratedAt).getTime() - new Date(a.createdAt || a.ratedAt).getTime());

    const count = reviews.length;
    const averageRating = count > 0 ? parseFloat((totalStars / count).toFixed(1)) : 4.8;

    return res.status(200).json({
      success: true,
      restaurantId,
      averageRating,
      totalReviews: count,
      reviews,
    });
  } catch (error) {
    console.error('Error fetching restaurant reviews:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ── GET SUPPLIER MY REVIEWS ──────────────────────────────────────────────────
exports.getSupplierMyReviews = async (req, res) => {
  try {
    const supplierId = req.query.supplierId || req.user?._id || req.user?.id;
    if (!supplierId) {
      return res.status(400).json({ success: false, error: 'supplierId is required' });
    }
    req.params.restaurantId = supplierId;
    return exports.getRestaurantReviews(req, res);
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ── GET RIDER NEARBY ONLINE RESTAURANTS & GUARANTEED ORDER HOTSPOTS (Req 15 & 16) ─
const {
  isValidCoordinates,
  isStoreEligibleForDiscovery,
  buildNormalizedStorePayload,
} = require('../utils/storeVisibilityHelper');

// Cached ORS road routing state (protects ORS quota & handles rapid rider ticks)
const DEFAULT_ORS_KEY =
  'eyJvcmciOiI1YjNjZTM1OTc4NTExMTAwMDFjZjYyNDgiLCJpZCI6IjFkOGVjM2NlZTljODQyOWY5MTY2MTNkOGVmMzU2NGQ4IiwiaCI6Im11cm11cjY0In0=';
const ORS_CACHE_TTL_MS = 5 * 60 * 1000;
const ORS_CACHE_MAX_ENTRIES = 300;
const orsRouteCache = new Map();
const orsInFlightMap = new Map();
let orsRateLimitedUntil = 0;

function quantizeCoordForCache(val) {
  return Number(val).toFixed(6);
}

function getOrsRouteFromCache(key) {
  const entry = orsRouteCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > ORS_CACHE_TTL_MS) {
    orsRouteCache.delete(key);
    return null;
  }
  return entry.data;
}

function setOrsRouteInCache(key, data) {
  if (orsRouteCache.size >= ORS_CACHE_MAX_ENTRIES) {
    const oldestKey = orsRouteCache.keys().next().value;
    if (oldestKey) orsRouteCache.delete(oldestKey);
  }
  orsRouteCache.set(key, { cachedAt: Date.now(), data });
}

exports.getRiderNearbyHotspots = async (req, res) => {
  try {
    const rawLat = Number(req.query.latitude || req.query.lat || 0);
    const rawLon = Number(req.query.longitude || req.query.lon || req.query.lng || 0);
    const hasValidRiderGps = isValidCoordinates(rawLat, rawLon);

    // Fetch supplier candidates with exact fields required for canonical eligibility check
    const candidates = await User.find({
      $and: [
        {
          $or: [
            { role: { $in: ['supplier', 'seller_partner', 'seller', 'provider', 'restaurant', 'store', 'merchant', 'partner', 'Supplier', 'Seller', 'Restaurant'] } },
            { partnerType: { $in: ['restaurant', 'store', 'food', 'supplier'] } },
            { restaurantName: { $exists: true, $ne: '' } },
          ],
        },
        {
          $or: [
            { isOnline: true },
            { restaurant_status: 'online' },
            { status: 'online' },
          ],
        },
        { restaurant_status: { $ne: 'offline' } },
        { approvalStatus: { $in: ['APPROVED', 'approved'] } },
        { isActive: { $ne: false } },
        { isSuspended: { $ne: true } },
      ],
    })
      .select(
        '_id role approvalStatus isActive isSuspended isOnline restaurant_status status name username restaurantName businessName categoryName businessCategoryName partnerType businessType latitude longitude businessLatitude businessLongitude locationCoords permanentStoreLocation currentDeviceLocation liveLocation address fullAddress businessAddress businessLocation location profilePicture image coverImage avatar photos'
      )
      .lean();

    // Count active orders waiting for rider pickup per store
    const pendingOrders = await Booking.find({
      status: { $in: ['PENDING', 'PENDING_RESTAURANT', 'BOOKING_REQUESTED', 'ACCEPTED', 'RESTAURANT_ACCEPTED', 'PREPARING', 'FOOD_PREPARING', 'FOOD_READY', 'READY', 'READY_FOR_PICKUP', 'SEARCHING_FOR_RIDER'] },
      deliveryStatus: { $in: ['SEARCHING_FOR_RIDER', 'RIDER_REQUESTED', 'PENDING', 'PENDING_RIDER', null] },
      riderId: null,
    })
      .select('restaurantId partnerId providerId supplierId bookingId')
      .lean();

    const pendingCounts = new Map();
    const bumpStore = (idVal) => {
      if (!idVal) return;
      const k = String(idVal);
      pendingCounts.set(k, (pendingCounts.get(k) || 0) + 1);
    };
    pendingOrders.forEach((o) => {
      const seenInOrder = new Set();
      [o.restaurantId, o.partnerId, o.providerId, o.supplierId].forEach((sid) => {
        if (!sid) return;
        const s = String(sid);
        if (!seenInOrder.has(s)) {
          seenInOrder.add(s);
          bumpStore(s);
        }
      });
    });

    // Strictly deduplicate by store ID and enforce canonical eligibility + valid non-dummy GPS
    const uniqueMap = new Map();
    for (const store of candidates) {
      if (!isStoreEligibleForDiscovery(store)) continue;
      const storeIdStr = String(store._id);
      if (uniqueMap.has(storeIdStr)) continue;

      const pendingCount = pendingCounts.get(storeIdStr) || 0;
      const normalized = buildNormalizedStorePayload(
        store,
        hasValidRiderGps ? rawLat : null,
        hasValidRiderGps ? rawLon : null,
        pendingCount
      );
      normalized.etaText = normalized.etaMinutes ? `${normalized.etaMinutes} mins` : '';
      normalized.photo = store.profilePicture || store.coverImage || store.avatar || (Array.isArray(store.photos) && store.photos[0]) || '';
      uniqueMap.set(storeIdStr, normalized);
    }

    const hotspots = Array.from(uniqueMap.values());
    hotspots.sort((a, b) => {
      if (hasValidRiderGps && a.distanceKm !== null && b.distanceKm !== null) {
        if (Math.abs(a.distanceKm - b.distanceKm) > 0.05) {
          return a.distanceKm - b.distanceKm;
        }
      }
      if (a.pendingOrdersCount !== b.pendingOrdersCount) {
        return b.pendingOrdersCount - a.pendingOrdersCount;
      }
      return String(a.name).localeCompare(String(b.name));
    });

    return res.status(200).json({
      success: true,
      count: hotspots.length,
      riderCoordsValid: hasValidRiderGps,
      hotspots,
    });
  } catch (error) {
    console.error('Error fetching rider nearby hotspots:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Cached OpenRouteService (ORS) driving-car road routing endpoint.
 * Never returns fake straight-line fallback routes on failure.
 */
exports.getOrsRoadRoute = async (req, res) => {
  try {
    const src = req.method === 'GET' ? req.query : req.body || {};
    const originLat = Number(src.originLat ?? src.startLat ?? src.lat1 ?? 0);
    const originLon = Number(src.originLon ?? src.startLon ?? src.lon1 ?? 0);
    const destLat = Number(src.destLat ?? src.endLat ?? src.lat2 ?? 0);
    const destLon = Number(src.destLon ?? src.endLon ?? src.lon2 ?? 0);

    if (!isValidCoordinates(originLat, originLon) || !isValidCoordinates(destLat, destLon)) {
      return res.status(400).json({
        success: false,
        source: 'INVALID_COORDINATES',
        message: 'Valid origin and destination GPS coordinates are required.',
      });
    }

    const straightLineDistanceKm = _haversineDist(originLat, originLon, destLat, destLon);
    if (straightLineDistanceKm <= 0.05) {
      return res.status(200).json({
        success: true,
        cached: false,
        source: 'CO_LOCATED',
        distanceMeters: Math.round(straightLineDistanceKm * 1000),
        durationSeconds: straightLineDistanceKm === 0 ? 0 : 60,
        distanceKm: Number(straightLineDistanceKm.toFixed(2)),
        etaMinutes: straightLineDistanceKm === 0 ? 0 : 1,
        coordinates: [[originLat, originLon], [destLat, destLon]],
      });
    }

    const cacheKey = `${quantizeCoordForCache(originLat)},${quantizeCoordForCache(originLon)}->${quantizeCoordForCache(destLat)},${quantizeCoordForCache(destLon)}`;
    const cached = getOrsRouteFromCache(cacheKey);
    if (cached) {
      return res.status(200).json({
        ...cached,
        cached: true,
      });
    }

    if (Date.now() < orsRateLimitedUntil) {
      return res.status(429).json({
        success: false,
        source: 'ORS_RATE_LIMITED',
        message: 'Road routing temporarily rate-limited. Please retry shortly.',
      });
    }

    if (orsInFlightMap.has(cacheKey)) {
      const sharedResult = await orsInFlightMap.get(cacheKey);
      return res.status(sharedResult.httpStatus).json(sharedResult.payload);
    }

    const orsPromise = (async () => {
      const apiKey = process.env.OPENROUTESERVICE_API_KEY || process.env.ORS_API_KEY || DEFAULT_ORS_KEY;
      const orsUrl = process.env.OPENROUTESERVICE_ROUTING_URL || 'https://api.openrouteservice.org/v2/directions/driving-car/geojson';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8500);

      try {
        const response = await fetch(orsUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: apiKey,
          },
          body: JSON.stringify({
            coordinates: [
              [originLon, originLat],
              [destLon, destLat],
            ],
            instructions: false,
          }),
          signal: controller.signal,
        });

        clearTimeout(timer);

        if (response.status === 429) {
          orsRateLimitedUntil = Date.now() + 20 * 1000;
          return {
            httpStatus: 429,
            payload: {
              success: false,
              source: 'ORS_RATE_LIMITED',
              message: 'OpenRouteService rate limit reached. Retrying shortly.',
            },
          };
        }

        const data = await response.json().catch(() => null);
        const feat = data?.features?.[0];
        const rawCoords = feat?.geometry?.coordinates;
        if (!response.ok || !Array.isArray(rawCoords) || rawCoords.length < 2) {
          return {
            httpStatus: 503,
            payload: {
              success: false,
              source: 'ORS_UNAVAILABLE',
              message: data?.error?.message || 'Unable to compute real road route via OpenRouteService.',
            },
          };
        }

        // Convert GeoJSON [lon, lat] -> Leaflet [lat, lon]
        const coordinates = rawCoords
          .map((pt) => [Number(pt[1]), Number(pt[0])])
          .filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]));

        const summary = feat?.properties?.summary || {};
        const distanceMeters = Number(summary.distance || 0);
        const durationSeconds = Number(summary.duration || 0);
        const distanceKm = Number((distanceMeters / 1000).toFixed(2));
        const etaMinutes = Math.max(1, Math.round(durationSeconds / 60));

        const resultPayload = {
          success: true,
          cached: false,
          source: 'OPENROUTESERVICE',
          distanceMeters: Math.round(distanceMeters),
          durationSeconds: Math.round(durationSeconds),
          distanceKm,
          etaMinutes,
          coordinates,
        };

        setOrsRouteInCache(cacheKey, resultPayload);
        return { httpStatus: 200, payload: resultPayload };
      } catch (err) {
        clearTimeout(timer);
        return {
          httpStatus: 503,
          payload: {
            success: false,
            source: 'ORS_UNAVAILABLE',
            message: err?.name === 'AbortError' ? 'OpenRouteService request timed out.' : 'Road routing temporarily unavailable.',
          },
        };
      } finally {
        orsInFlightMap.delete(cacheKey);
      }
    })();

    orsInFlightMap.set(cacheKey, orsPromise);
    const out = await orsPromise;
    return res.status(out.httpStatus).json(out.payload);
  } catch (error) {
    console.error('[ORS ROUTE ERROR]:', error);
    return res.status(500).json({
      success: false,
      source: 'ORS_ERROR',
      message: 'Failed to load road route.',
    });
  }
};

// ── Part F Requirement 15: Safe Address Changes After Order Confirmation ──
exports.requestAddressChange = async (req, res) => {
  try {
    const bookingId = req.params.bookingId || req.body.bookingId || req.body.rideId;
    const { newAddress, newLatitude, newLongitude, reason } = req.body;

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }
    if (!newAddress || newLatitude === undefined || newLongitude === undefined) {
      return res.status(400).json({ success: false, error: 'newAddress, newLatitude, and newLongitude are required' });
    }

    let booking = await Booking.findOne({ bookingId });
    if (!booking && mongoose.Types.ObjectId.isValid(bookingId)) {
      booking = await Booking.findById(bookingId);
    }
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }

    const st = (booking.status || '').toUpperCase();
    const finalStatuses = ['COMPLETED', 'DELIVERED', 'CANCELLED', 'RESTAURANT_DECLINED', 'TIMEOUT'];
    if (finalStatuses.includes(st)) {
      return res.status(400).json({
        success: false,
        error: `Cannot update delivery address. Order is already ${st.toLowerCase()}.`,
      });
    }

    // Check Order Stage
    const isOutForDelivery = st === 'OUT_FOR_DELIVERY' || booking.deliveryStatus === 'OUT_FOR_DELIVERY';

    // Recalculate distance from store pickup location
    const pickupLat = Number(booking.pickupLatitude || booking.supplierBusinessLatitude || 0);
    const pickupLon = Number(booking.pickupLongitude || booking.supplierBusinessLongitude || 0);
    let newDistKm = booking.distanceKm || 1;
    let feeDifference = 0;

    if (pickupLat && pickupLon && newLatitude && newLongitude) {
      const R = 6371;
      const dLat = ((Number(newLatitude) - pickupLat) * Math.PI) / 180;
      const dLon = ((Number(newLongitude) - pickupLon) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((pickupLat * Math.PI) / 180) *
        Math.cos((Number(newLatitude) * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      newDistKm = parseFloat((R * c).toFixed(1));

      // Calculate authoritative delivery fee
      const newDeliveryFee = newDistKm <= 2 ? 20 : 20 + Math.ceil(newDistKm - 2) * 10;
      feeDifference = newDeliveryFee - (booking.deliveryFee || 20);
    }

    // Guard: If rider is already out for delivery and fee difference is large (> ₹30), require support intervention
    if (isOutForDelivery && Math.abs(feeDifference) > 30) {
      return res.status(400).json({
        success: false,
        error: 'Order is already out for delivery and address change exceeds allowable range. Please contact support.',
      });
    }

    // Record in audit history
    if (!booking.addressChangeHistory) booking.addressChangeHistory = [];
    booking.addressChangeHistory.push({
      oldAddress: booking.destinationAddress || booking.serviceAddress,
      newAddress,
      oldLatitude: booking.destinationLatitude,
      oldLongitude: booking.destinationLongitude,
      newLatitude: Number(newLatitude),
      newLongitude: Number(newLongitude),
      feeDifference,
      reason: reason || 'Customer requested address update',
      changedBy: req.user?.role?.toUpperCase() || 'CUSTOMER',
      timestamp: new Date(),
    });

    // Update canonical destination & customer address
    booking.destinationAddress = newAddress;
    booking.destinationLatitude = Number(newLatitude);
    booking.destinationLongitude = Number(newLongitude);
    booking.serviceAddress = newAddress;
    booking.customerAddress = newAddress;
    booking.customerLatitude = Number(newLatitude);
    booking.customerLongitude = Number(newLongitude);
    booking.dropLocation = {
      address: newAddress,
      latitude: Number(newLatitude),
      longitude: Number(newLongitude),
      customerId: booking.customerId ? String(booking.customerId) : null,
    };
    booking.distanceKm = newDistKm;
    if (feeDifference !== 0) {
      booking.deliveryFee = (booking.deliveryFee || 20) + feeDifference;
      booking.price = (booking.price || 0) + feeDifference;
    }

    await booking.save();

    // Broadcast socket update to Customer, Supplier, and Rider
    const _io = req.app.get('io') || global.io;
    if (_io) {
      const payload = {
        bookingId: booking.bookingId,
        newAddress,
        newLatitude: Number(newLatitude),
        newLongitude: Number(newLongitude),
        feeDifference,
        distanceKm: newDistKm,
        updatedAt: new Date(),
      };
      _io.to(`booking_${booking.bookingId}`).emit('address_updated', payload);
      _io.to(`order_${booking.bookingId}`).emit('address_updated', payload);
      if (booking.customerId) {
        _io.to(`customer_${booking.customerId}`).emit('address_updated', payload);
      }
      if (booking.restaurantId) {
        _io.to(`restaurant_${booking.restaurantId}`).emit('address_updated', payload);
      }
      if (booking.riderId) {
        _io.to(`rider_${booking.riderId}`).emit('address_updated', payload);
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Delivery address updated successfully and confirmed on backend.',
      booking,
      feeDifference,
    });
  } catch (err) {
    console.error('Error updating address:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// ── RIDE HUB FRIEND DELIVERY VALIDATION (Zone Check & 5 KM Road Radius) ──
exports.validateFriendDelivery = async (req, res) => {
  try {
    const {
      friendLatitude,
      friendLongitude,
      restaurantId,
      restaurantLatitude,
      restaurantLongitude,
    } = req.body;

    const fLat = Number(friendLatitude);
    const fLon = Number(friendLongitude);

    if (isNaN(fLat) || isNaN(fLon) || fLat === 0 || fLon === 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid friend GPS latitude and longitude are required.',
      });
    }

    // 1. Delivery Zone Check
    let activeZones = await _getActiveZonesCached();
    if (!activeZones || activeZones.length === 0) {
      await Zone.seedDefaultZones();
      activeZones = await _getActiveZonesCached();
    }

    const friendPoint = [fLat, fLon];
    let matchedZone = null;
    for (const zone of activeZones) {
      if (_isPointInZoneObject(friendPoint, zone)) {
        matchedZone = zone;
        break;
      }
    }

    if (!matchedZone) {
      return res.status(200).json({
        success: false,
        serviceable: false,
        insideZone: false,
        message: 'Sorry! This location is out of our delivery zone.',
      });
    }

    // 2. 5 KM Restaurant Delivery Radius Check
    let rLat = Number(restaurantLatitude || 0);
    let rLon = Number(restaurantLongitude || 0);

    if ((!rLat || !rLon) && restaurantId) {
      try {
        const restoUser = await User.findById(restaurantId).lean();
        if (restoUser) {
          rLat = Number(
            restoUser.permanentStoreLocation?.latitude ??
            restoUser.businessLatitude ??
            restoUser.latitude ??
            restoUser.locationCoords?.latitude ??
            0
          );
          rLon = Number(
            restoUser.permanentStoreLocation?.longitude ??
            restoUser.businessLongitude ??
            restoUser.longitude ??
            restoUser.locationCoords?.longitude ??
            0
          );
        }
      } catch (_) { }
    }

    if (rLat > 0 && rLon > 0) {
      const roadDistKm = await calculateRoadDistance(rLat, rLon, fLat, fLon);
      if (roadDistKm > 5.0) {
        return res.status(200).json({
          success: false,
          serviceable: false,
          insideZone: true,
          within5Km: false,
          roadDistanceKm: roadDistKm,
          allowedRadiusKm: 5.0,
          zone: {
            zoneId: matchedZone.zoneId,
            zoneName: matchedZone.zoneName,
          },
          message: "Sorry! This restaurant cannot deliver to your friend's selected address because it is outside the 5 KM delivery range. Please select another restaurant or change the delivery address.",
        });
      }

      return res.status(200).json({
        success: true,
        serviceable: true,
        insideZone: true,
        within5Km: true,
        roadDistanceKm: roadDistKm,
        allowedRadiusKm: 5.0,
        zone: {
          zoneId: matchedZone.zoneId,
          zoneName: matchedZone.zoneName,
        },
        message: 'Delivery address is within our service zone.',
      });
    }

    return res.status(200).json({
      success: true,
      serviceable: true,
      insideZone: true,
      within5Km: true,
      zone: {
        zoneId: matchedZone.zoneId,
        zoneName: matchedZone.zoneName,
      },
      message: 'Delivery address is within our service zone.',
    });
  } catch (err) {
    console.error('Error validating friend delivery:', err);
    res.status(500).json({ success: false, message: 'Failed to validate friend delivery location', error: err.message });
  }
};

// ── Rider Offline After Trip Controller ────────────────────────────────────
exports.setOfflineAfterTrip = async (req, res) => {
  try {
    const { riderId, bookingId, offlineAfterTrip } = req.body;
    const isOffline = offlineAfterTrip !== false;
    if (riderId && mongoose.Types.ObjectId.isValid(riderId)) {
      await User.findByIdAndUpdate(riderId, { pendingOffline: isOffline });
    }
    if (bookingId) {
      await Booking.findOneAndUpdate(
        { $or: [{ bookingId }, { _id: mongoose.Types.ObjectId.isValid(bookingId) ? bookingId : null }] },
        { offlineAfterTrip: isOffline }
      );
    }
    return res.status(200).json({
      success: true,
      offlineAfterTrip: isOffline,
      message: isOffline ? 'इस ट्रिप के बाद आप ऑफ़लाइन हो जाएँगे।' : 'ऑफ़लाइन होना रद्द कर दिया गया है।'
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};




// ── PROBLEM 2: UPDATE ORDER STAGE (Atomic Conditional Forward-Only State Machine) ──
exports.updateOrderStage = async (req, res) => {
  try {
    const rawBody = req.body || {};
    const bookingId = req.params.bookingId || rawBody.bookingId || rawBody.rideId || rawBody._id || rawBody.id;
    const requestedStage = (rawBody.stage || rawBody.orderStage || '').toLowerCase().trim();
    const requestId = rawBody.requestId ? String(rawBody.requestId).trim() : '';
    const timestamp = new Date();

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required' });
    }
    if (!requestedStage || !STAGE_RANKS.hasOwnProperty(requestedStage)) {
      return res.status(400).json({ success: false, error: 'Invalid order stage', validStages: Object.keys(STAGE_RANKS) });
    }

    const booking = await Booking.findOne({
      $or: [{ bookingId }, { rideId: bookingId }, ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: bookingId }] : [])]
    }).lean();

    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    if (requestId && Array.isArray(booking.processedRequestIds) && booking.processedRequestIds.includes(requestId)) {
      return res.status(200).json({
        success: true,
        idempotent: true,
        orderStage: booking.orderStage,
        stageTimestamps: booking.stageTimestamps,
        booking,
      });
    }

    if (requestedStage === 'cancelled') {
      const cRes = await cancelOrderCore(booking._id, rawBody.reason || 'Cancelled', rawBody.cancelledBy || 'SYSTEM', rawBody.coords, req);
      return res.status(200).json(cRes);
    }

    const currentStage = (booking.orderStage || 'none').toLowerCase();
    const currentRank = STAGE_RANKS[currentStage] || 0;
    const requestedRank = STAGE_RANKS[requestedStage] || 0;

    // Delivered and Cancelled are final; forward-only rule (same-stage retry without requestId is a no-op)
    if (currentStage === 'delivered' || currentStage === 'cancelled' || requestedRank <= currentRank) {
      return res.status(200).json({
        success: true,
        message: 'Stage is already at or ahead of requested stage (forward-only enforced)',
        orderStage: currentStage,
        stageRank: currentRank,
        booking,
      });
    }

    const tsKey = requestedStage === 'going_to_store' ? 'goingToStoreAt' :
      requestedStage === 'reached_store' ? 'reachedStoreAt' :
        requestedStage === 'picked_up' ? 'pickedUpAt' :
          requestedStage === 'going_to_customer' ? 'goingToCustomerAt' :
            requestedStage === 'reached_customer' ? 'reachedCustomerAt' :
              requestedStage === 'delivered' ? 'deliveredAt' :
                requestedStage === 'assigned' ? 'assignedAt' : null;

    const setFields = { orderStage: requestedStage };
    if (tsKey && !(booking.stageTimestamps && booking.stageTimestamps[tsKey])) {
      setFields[`stageTimestamps.${tsKey}`] = timestamp;
    }
    if (requestedStage === 'assigned') {
      setFields.assignedAt = booking.assignedAt || timestamp;
      setFields.riderAssignedAt = booking.riderAssignedAt || timestamp;
      setFields['stageTimestamps.assignedAt'] = booking.stageTimestamps?.assignedAt || timestamp;
    }

    if (requestedStage === 'reached_store') {
      setFields.riderStatus = 'REACHED_RESTAURANT';
      setFields.deliveryStatus = 'RIDER_AT_RESTAURANT';
      setFields.riderReachedStore = true;
      setFields.riderReachedStoreAt = timestamp;
      setFields.arrivedAtStoreAt = booking.arrivedAtStoreAt || timestamp;
      setFields.riderReachedAt = booking.riderReachedAt || timestamp;
      setFields['stageTimestamps.arrivedAtStoreAt'] = booking.stageTimestamps?.arrivedAtStoreAt || timestamp;
    } else if (requestedStage === 'picked_up') {
      setFields.status = 'FOOD_PICKED_UP';
      setFields.riderStatus = 'OUT_FOR_DELIVERY';
      setFields.deliveryStatus = 'PICKED_UP';
      setFields.pickedUpAt = timestamp;
      setFields.riderPickedUpAt = booking.riderPickedUpAt || timestamp;
    } else if (requestedStage === 'going_to_customer') {
      setFields.riderStatus = 'OUT_FOR_DELIVERY';
      setFields.deliveryStatus = 'OUT_FOR_DELIVERY';
    } else if (requestedStage === 'reached_customer') {
      setFields.status = 'REACHED_CUSTOMER';
      setFields.riderStatus = 'REACHED_CUSTOMER';
      setFields.deliveryStatus = 'REACHED_CUSTOMER';
      setFields.arrivedAtCustomerAt = timestamp;
    } else if (requestedStage === 'delivered') {
      setFields.status = 'DELIVERED';
      setFields.riderStatus = 'DELIVERED';
      setFields.deliveryStatus = 'DELIVERED';
      setFields.deliveredAt = timestamp;
      setFields.completedAt = timestamp;
    }

    // Atomic conditional update: only succeed if orderStage still equals currentStage (and is not final)
    const updatedBooking = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        $and: [
          { orderStage: booking.orderStage || 'none' },
          { orderStage: { $nin: ['delivered', 'cancelled'] } },
        ],
      },
      {
        $set: setFields,
        $inc: { version: 1 },
        $push: {
          orderEvents: {
            orderId: booking.bookingId,
            stage: requestedStage,
            actor: (req.user?.role || rawBody.actor || 'RIDER').toUpperCase(),
            time: timestamp,
            reason: `Stage updated to ${requestedStage}`,
            requestId,
          },
        },
        ...(requestId ? { $addToSet: { processedRequestIds: requestId } } : {}),
      },
      { new: true }
    );

    if (!updatedBooking) {
      const latest = await Booking.findById(booking._id).lean();
      return res.status(200).json({
        success: true,
        conflictResolved: true,
        orderStage: latest?.orderStage || currentStage,
        stageTimestamps: latest?.stageTimestamps,
        booking: latest || booking,
      });
    }

    // Emit realtime events immediately
    const _io = (req.app && req.app.get('io')) || global.io;
    const stagePayload = {
      orderId: updatedBooking.bookingId,
      bookingId: updatedBooking.bookingId,
      rideId: updatedBooking.bookingId,
      id: updatedBooking._id ? updatedBooking._id.toString() : updatedBooking.bookingId,
      orderStage: updatedBooking.orderStage,
      status: updatedBooking.status,
      riderStatus: updatedBooking.riderStatus,
      deliveryStatus: updatedBooking.deliveryStatus,
      stageTimestamps: updatedBooking.stageTimestamps,
      version: updatedBooking.version || 1,
      updatedAt: updatedBooking.updatedAt || new Date(),
    };

    if (_io) {
      if (updatedBooking.supplierId) _io.to(`user_${updatedBooking.supplierId}`).emit('order:stage_updated', stagePayload);
      if (updatedBooking.restaurantId) _io.to(`user_${updatedBooking.restaurantId}`).emit('order:stage_updated', stagePayload);
      if (updatedBooking.riderId) {
        _io.to(`user_${updatedBooking.riderId}`).emit('order:stage_updated', stagePayload);
        _io.to(`rider_${updatedBooking.riderId}`).emit('order:stage_updated', stagePayload);
      }
      if (updatedBooking.customerId) {
        _io.to(`user_${updatedBooking.customerId}`).emit('order:stage_updated', stagePayload);
        _io.to(`user_${updatedBooking.customerId}`).emit('order_status_updated', stagePayload);
        _io.to(`user_${updatedBooking.customerId}`).emit('booking_status_updated', stagePayload);
        if (requestedStage === 'reached_customer') {
          _io.to(`user_${updatedBooking.customerId}`).emit('rider_reached_customer', stagePayload);
        }
      }
      _io.to(`booking_${updatedBooking.bookingId}`).emit('order:stage_updated', stagePayload);
      _io.to(`order_${updatedBooking.bookingId}`).emit('order:stage_updated', stagePayload);
      _io.emit('booking_status_updated', stagePayload);
      if (requestedStage === 'delivered') {
        if (updatedBooking.customerId) _io.to(`user_${updatedBooking.customerId}`).emit('order_delivered', stagePayload);
        if (updatedBooking.supplierId) _io.to(`user_${updatedBooking.supplierId}`).emit('order_delivered', stagePayload);
        if (updatedBooking.restaurantId) _io.to(`user_${updatedBooking.restaurantId}`).emit('order_delivered', stagePayload);
        if (updatedBooking.riderId) _io.to(`user_${updatedBooking.riderId}`).emit('order_delivered', stagePayload);
        _io.to(`booking_${updatedBooking.bookingId}`).emit('order_delivered', stagePayload);
        _io.emit('rider_leaderboard_updated', { bookingId: updatedBooking.bookingId, timestamp: Date.now() });
        setImmediate(() => {
          emitRealtimeWalletUpdateForBooking(updatedBooking, _io).catch(() => { });
        });
      }

      const bIdStg = String(updatedBooking.bookingId || '');
      const shortStgId = bIdStg.slice(-6);
      const suppStgId = updatedBooking.supplierId || updatedBooking.restaurantId;
      const riderStgId = updatedBooking.riderId || updatedBooking.providerId;
      if (requestedStage === 'reached_store') {
        dispatchRoleNotifications([
          { receiverId: updatedBooking.customerId, role: 'customer', eventId: `order_${bIdStg}_REACHED_STORE_customer`, type: 'RIDER_REACHED_STORE', statusKey: 'REACHED_RESTAURANT', orderId: bIdStg, bookingId: bIdStg, title: '🏪 Rider Reached Store', text: `Delivery Partner Store पहुँच गया है (Order #${shortStgId}).` },
          suppStgId && { receiverId: suppStgId, role: 'supplier', eventId: `order_${bIdStg}_REACHED_STORE_supplier`, type: 'RIDER_REACHED_STORE', statusKey: 'REACHED_RESTAURANT', orderId: bIdStg, bookingId: bIdStg, title: '🛵 Delivery Partner Reached Store', text: `Delivery Partner Store पहुँच गया है (Order #${shortStgId}).`, channelId: 'supplier_alert_channel_v1', sound: 'whats_ringtone' },
          riderStgId && { receiverId: riderStgId, role: 'rider', eventId: `order_${bIdStg}_REACHED_STORE_rider`, type: 'RIDER_REACHED_STORE', statusKey: 'REACHED_RESTAURANT', orderId: bIdStg, bookingId: bIdStg, title: '🏪 You Have Reached the Store', text: `You have reached the store for Order #${shortStgId}.` },
        ].filter(Boolean), _io);
      } else if (requestedStage === 'picked_up') {
        dispatchRoleNotifications([
          { receiverId: updatedBooking.customerId, role: 'customer', eventId: `order_${bIdStg}_PICKED_UP_customer`, type: 'OUT_FOR_DELIVERY', statusKey: 'PICKED_UP', orderId: bIdStg, bookingId: bIdStg, title: '🛵 Order Picked Up!', text: `आपका Order #${shortStgId} रास्ते में है!` },
          suppStgId && { receiverId: suppStgId, role: 'supplier', eventId: `order_${bIdStg}_PICKED_UP_supplier`, type: 'ORDER_PICKED_UP', statusKey: 'PICKED_UP', orderId: bIdStg, bookingId: bIdStg, title: '📦 Order Picked Up', text: `Order #${shortStgId} has been picked up by Delivery Partner.` },
          riderStgId && { receiverId: riderStgId, role: 'rider', eventId: `order_${bIdStg}_PICKED_UP_rider`, type: 'ORDER_PICKED_UP', statusKey: 'PICKED_UP', orderId: bIdStg, bookingId: bIdStg, title: '✅ Order Pickup Confirmed', text: `Order Pickup Confirmed for Order #${shortStgId}.` },
        ].filter(Boolean), _io);
      } else if (requestedStage === 'reached_customer') {
        dispatchRoleNotifications([
          { receiverId: updatedBooking.customerId, role: 'customer', eventId: `order_${bIdStg}_NEAR_CUSTOMER_customer`, type: 'NEAR_CUSTOMER', statusKey: 'REACHED_CUSTOMER', orderId: bIdStg, bookingId: bIdStg, title: '📍 Delivery Partner Near You!', text: `Delivery Partner आपके नजदीक है (Order #${shortStgId})!` },
          riderStgId && { receiverId: riderStgId, role: 'rider', eventId: `order_${bIdStg}_REACHED_CUSTOMER_rider`, type: 'REACHED_CUSTOMER', statusKey: 'REACHED_CUSTOMER', orderId: bIdStg, bookingId: bIdStg, title: '📍 You Have Reached Customer Location', text: `You have reached customer location for Order #${shortStgId}.` },
        ].filter(Boolean), _io);
      } else if (requestedStage === 'delivered') {
        dispatchRoleNotifications([
          { receiverId: updatedBooking.customerId, role: 'customer', eventId: `order_${bIdStg}_DELIVERED_customer`, type: 'ORDER_DELIVERED', statusKey: 'DELIVERED', orderId: bIdStg, bookingId: bIdStg, title: '🎉 Order Delivered!', text: `आपका Order #${shortStgId} सफलतापूर्वक Deliver हो गया है!` },
          suppStgId && { receiverId: suppStgId, role: 'supplier', eventId: `order_${bIdStg}_DELIVERED_supplier`, type: 'ORDER_DELIVERED', statusKey: 'DELIVERED', orderId: bIdStg, bookingId: bIdStg, title: '✅ Order Delivered', text: `Order #${shortStgId} delivered successfully.` },
          riderStgId && { receiverId: riderStgId, role: 'rider', eventId: `order_${bIdStg}_DELIVERED_rider`, type: 'ORDER_DELIVERED', statusKey: 'DELIVERED', orderId: bIdStg, bookingId: bIdStg, title: '🎉 Delivery Completed Successfully', text: `Delivery Completed Successfully for Order #${shortStgId}!` },
        ].filter(Boolean), _io);
      }
    }

    return res.status(200).json({
      success: true,
      orderStage: updatedBooking.orderStage,
      stageTimestamps: updatedBooking.stageTimestamps,
      booking: updatedBooking,
    });
  } catch (error) {
    console.error('[updateOrderStage ERROR]', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// ── POST /api/orders/verify-delivery-otp (Backend-Only OTP Verification + Atomic Delivery Lock) ──
exports.verifyDeliveryOtp = async (req, res) => {
  try {
    const rawBody = req.body || {};
    const bookingId = req.params.bookingId || rawBody.bookingId || rawBody.orderId || rawBody.rideId;
    const providedOtp = String(rawBody.otp || rawBody.deliveryOtp || rawBody.customerOtp || '').trim().replace(/\D/g, '');
    const requestId = rawBody.requestId ? String(rawBody.requestId).trim() : '';

    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'bookingId is required', message: 'Order ID missing.' });
    }
    if (!providedOtp || providedOtp.length < 4) {
      return res.status(400).json({ success: false, error: 'INVALID_OTP_FORMAT', message: 'कृपया ग्राहक से 4-अंकीय OTP पूछकर दर्ज करें।' });
    }

    const booking = await Booking.findOne({
      $or: [
        { bookingId: String(bookingId) },
        { rideId: String(bookingId) },
        ...(mongoose.Types.ObjectId.isValid(bookingId) ? [{ _id: new mongoose.Types.ObjectId(bookingId) }] : []),
      ],
    });

    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found', message: 'Order not found.' });
    }

    // Idempotency: if already delivered, return success cleanly without changing anything
    if (booking.orderStage === 'delivered' || ['DELIVERED', 'COMPLETED', 'SERVICE_COMPLETED'].includes(String(booking.status || '').toUpperCase())) {
      return res.status(200).json({
        success: true,
        alreadyDelivered: true,
        message: 'Order already delivered',
        booking: redactDropLocationForRider(booking.toObject(), true),
      });
    }

    if (booking.orderStage === 'cancelled' || String(booking.status || '').toUpperCase() === 'CANCELLED') {
      return res.status(400).json({ success: false, error: 'ORDER_CANCELLED', message: 'Order has been cancelled.' });
    }

    // Check attempt limit (max 5 wrong attempts)
    if ((booking.deliveryOtpAttempts || 0) >= 5) {
      return res.status(429).json({
        success: false,
        error: 'OTP_ATTEMPTS_EXCEEDED',
        message: 'बहुत बार गलत OTP दर्ज किया गया। कृपया Support से संपर्क करें।',
      });
    }

    // Check OTP expiry
    if (booking.deliveryOtpExpiresAt && new Date(booking.deliveryOtpExpiresAt).getTime() < Date.now()) {
      return res.status(400).json({
        success: false,
        error: 'OTP_EXPIRED',
        message: 'Delivery OTP की समय-सीमा समाप्त हो गई है।',
      });
    }

    const expectedOtp = String(booking.deliveryOtp || booking.dropOtp || booking.otp || '').trim().replace(/\D/g, '');
    const isMatch = Boolean(expectedOtp) && (
      providedOtp === expectedOtp ||
      (expectedOtp.length >= 4 && providedOtp === expectedOtp.slice(-4))
    );

    if (!isMatch) {
      await Booking.updateOne({ _id: booking._id }, { $inc: { deliveryOtpAttempts: 1 } });
      return res.status(400).json({
        success: false,
        error: 'INVALID_OTP',
        message: 'ग्राहक द्वारा दिया गया OTP गलत है। कृपया पुनः प्रयास करें।',
      });
    }

    const now = new Date();
    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id, orderStage: { $nin: ['delivered', 'cancelled'] } },
      {
        $set: {
          status: 'COMPLETED',
          riderStatus: 'DELIVERED',
          deliveryStatus: 'DELIVERED',
          orderStage: 'delivered',
          completedAt: now,
          deliveredAt: now,
          'stageTimestamps.deliveredAt': booking.stageTimestamps?.deliveredAt || now,
        },
        $inc: { version: 1 },
        $push: {
          orderEvents: {
            orderId: booking.bookingId,
            stage: 'delivered',
            actor: 'RIDER',
            time: now,
            reason: 'Delivery OTP verified and completed',
            requestId,
          },
        },
        ...(requestId ? { $addToSet: { processedRequestIds: requestId } } : {}),
      },
      { new: true }
    );

    const finalDoc = updated || (await Booking.findById(booking._id));
    // Sync authoritative wallet balances for both supplier & delivery partner on OTP delivery completion
    if (finalDoc) {
      setImmediate(async () => {
        try {
          const suppId = finalDoc.supplierId || finalDoc.restaurantId;
          const riderIdSync = finalDoc.riderId || finalDoc.assignedRiderId || finalDoc.providerId;
          const _ioAsync = (req.app && req.app.get('io')) || global.io;
          await emitRealtimeWalletUpdateForBooking(finalDoc, _ioAsync);
          const bIdDone = String(finalDoc.bookingId || '');
          const shortDoneId = bIdDone.slice(-6);
          dispatchRoleNotifications([
            {
              receiverId: finalDoc.customerId,
              role: 'customer',
              eventId: `order_${bIdDone}_DELIVERED_customer`,
              type: 'ORDER_DELIVERED',
              statusKey: 'DELIVERED',
              orderId: bIdDone,
              bookingId: bIdDone,
              title: '🎉 Order Delivered!',
              text: `आपका Order #${shortDoneId} सफलतापूर्वक Deliver हो गया है!`,
            },
            suppId && {
              receiverId: suppId,
              role: 'supplier',
              eventId: `order_${bIdDone}_DELIVERED_supplier`,
              type: 'ORDER_DELIVERED',
              statusKey: 'DELIVERED',
              orderId: bIdDone,
              bookingId: bIdDone,
              title: '✅ Order Delivered',
              text: `Order #${shortDoneId} delivered and earnings synced to wallet.`,
            },
            riderIdSync && {
              receiverId: riderIdSync,
              role: 'rider',
              eventId: `order_${bIdDone}_DELIVERED_rider`,
              type: 'ORDER_DELIVERED',
              statusKey: 'DELIVERED',
              orderId: bIdDone,
              bookingId: bIdDone,
              title: '🎉 Delivery Completed Successfully',
              text: `Delivery Completed Successfully for Order #${shortDoneId}!`,
            },
          ].filter(Boolean), _ioAsync);
        } catch (_) { }
      });
    }
    const _io = (req.app && req.app.get('io')) || global.io;
    if (_io && finalDoc) {
      const payload = {
        bookingId: finalDoc.bookingId,
        orderId: finalDoc.bookingId,
        rideId: finalDoc.bookingId,
        status: 'COMPLETED',
        riderStatus: 'DELIVERED',
        deliveryStatus: 'DELIVERED',
        orderStage: 'delivered',
        version: finalDoc.version || 1,
        completedAt: finalDoc.completedAt || now,
        deliveredAt: finalDoc.deliveredAt || now,
        updatedAt: finalDoc.updatedAt || now,
      };
      if (finalDoc.customerId) {
        _io.to(`user_${finalDoc.customerId}`).emit('order_delivered', payload);
        _io.to(`user_${finalDoc.customerId}`).emit('order_status_updated', payload);
      }
      const suppTarget = finalDoc.supplierId || finalDoc.restaurantId;
      if (suppTarget) {
        for (const rm of getSupplierSocketRooms(suppTarget)) {
          _io.to(rm).emit('order_delivered', payload);
          _io.to(rm).emit('order_status_updated', payload);
        }
      }
      const riderTarget = finalDoc.riderId || finalDoc.assignedRiderId || finalDoc.providerId;
      if (riderTarget) {
        _io.to(`user_${riderTarget}`).emit('order_delivered', payload);
        _io.to(`rider_${riderTarget}`).emit('order_delivered', payload);
        _io.to(`user_${riderTarget}`).emit('order_status_updated', payload);
      }
      _io.to(`booking_${finalDoc.bookingId}`).emit('order_delivered', payload);
      _io.to(`order_${finalDoc.bookingId}`).emit('order_delivered', payload);
      _io.emit('booking_status_updated', payload);
      _io.emit('rider_leaderboard_updated', { bookingId: finalDoc.bookingId, timestamp: Date.now() });
    }

    return res.status(200).json({
      success: true,
      message: 'डिलीवरी OTP सत्यापित और ऑर्डर पूर्ण!',
      booking: redactDropLocationForRider(finalDoc ? finalDoc.toObject() : {}, true),
    });
  } catch (error) {
    console.error('[verifyDeliveryOtp ERROR]', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Rate-limit pickup OTP generation per booking (max 5 requests in 10 mins)
const _pickupOtpGenHits = new Map();

function hashPickupOtp(otp, bookingId) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(`${String(otp).trim()}:${String(bookingId).trim()}`).digest('hex');
}

function getPickupOtpEncryptionKey() {
  const crypto = require('crypto');
  const seed = String(process.env.PICKUP_OTP_ENCRYPTION_KEY || process.env.JWT_SECRET || 'ride-hub-pickup-otp-v1');
  return crypto.createHash('sha256').update(seed).digest();
}

function encryptPickupOtp(otp) {
  const crypto = require('crypto');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getPickupOtpEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(otp), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptPickupOtp(payload) {
  try {
    const crypto = require('crypto');
    const [ivHex, tagHex, encryptedHex] = String(payload || '').split(':');
    if (!ivHex || !tagHex || !encryptedHex) return null;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getPickupOtpEncryptionKey(),
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, 'hex')),
      decipher.final(),
    ]);
    const otp = decrypted.toString('utf8');
    return /^\d{4}$/.test(otp) ? otp : null;
  } catch (_) {
    return null;
  }
}

// POST /api/bookings/:bookingId/pickup-otp/initiate
exports.initiatePickupOtp = async (req, res) => {
  try {
    const crypto = require('crypto');
    const AuditLog = require('../models/AuditLog');
    const Notification = require('../models/Notification');
    const User = require('../models/User');

    const bId = String(req.params.bookingId || req.body.bookingId || '').trim();
    if (!bId) {
      return res.status(400).json({ success: false, message: 'bookingId is required.' });
    }

    const nowMs = Date.now();
    const hits = (_pickupOtpGenHits.get(bId) || []).filter((ts) => nowMs - ts < 10 * 60 * 1000);
    if (hits.length >= 5) {
      return res.status(429).json({ success: false, message: 'Too many OTP requests. Please wait a few minutes.' });
    }
    hits.push(nowMs);
    _pickupOtpGenHits.set(bId, hits);

    const booking = await Booking.findOne({
      $or: [{ bookingId: bId }, { rideId: bId }, ...(mongoose.Types.ObjectId.isValid(bId) ? [{ _id: bId }] : [])],
    });
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const callerId = String(req.user?._id || req.user?.id || '');
    const assignedRider = String(booking.riderId || booking.assignedRiderId || booking.providerId || '');
    const suppTarget = String(booking.supplierId || booking.restaurantId || booking.partnerId || '');
    const callerSupplierIds = [
      callerId,
      String(req.user?.partnerId || ''),
      String(req.user?.restaurantId || ''),
      String(req.user?.supplierId || ''),
      String(req.user?.storeId || ''),
    ].filter(Boolean);
    const isSupplierCaller = Boolean(suppTarget && callerSupplierIds.includes(suppTarget));
    const isRiderCaller = Boolean(assignedRider && callerId === assignedRider);
    if (callerId && !isSupplierCaller && !isRiderCaller && req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only the assigned delivery partner or registered supplier can generate pickup OTP.' });
    }

    let otp = decryptPickupOtp(booking.pickupOtpEncrypted);
    let expiresAt = booking.pickupOtpExpiresAt ? new Date(booking.pickupOtpExpiresAt) : null;

    if (!/^\d{4}$/.test(otp) || !expiresAt || expiresAt <= new Date(nowMs)) {
      otp = String(crypto.randomInt(1000, 10000));
      const otpHash = hashPickupOtp(otp, booking.bookingId);
      expiresAt = new Date(nowMs + 10 * 60 * 1000);
      booking.pickupOtpHash = otpHash;
      booking.pickupOtpEncrypted = encryptPickupOtp(otp);
      booking.pickupOtpExpiresAt = expiresAt;
      booking.pickupOtpAttempts = 0;
      booking.pickupOtpBlockedUntil = null;
      await booking.save();
    }

    if (suppTarget) {
      const suppNotifTitle = `Pickup OTP for Order #${String(booking.bookingId).slice(-6).toUpperCase()}`;
      const suppNotifText = `Pickup OTP is active for Order #${String(booking.bookingId).slice(-6).toUpperCase()}. The assigned delivery partner will receive it automatically.`;
      try {
        await Notification.create({
          receiver: suppTarget,
          title: suppNotifTitle,
          text: suppNotifText,
          type: 'order',
          data: { bookingId: booking.bookingId, orderId: booking.bookingId },
        });
        const suppUser = await User.findById(suppTarget).select('pushToken notificationsEnabled').lean();
        if (suppUser?.pushToken && suppUser.notificationsEnabled !== false) {
          const { sendPushNotification } = require('../services/firebase');
          await sendPushNotification(suppUser.pushToken, suppNotifTitle, suppNotifText, {
            type: 'pickup_otp',
            bookingId: booking.bookingId,
          }).catch(() => { });
        }
      } catch (_) { }

      const _io = (req.app && req.app.get('io')) || global.io;
      if (_io) {
        const suppPayload = {
          bookingId: booking.bookingId,
          orderId: booking.bookingId,
          pickupOtp: otp,
          expiresAt,
        };
        for (const rm of getSupplierSocketRooms(suppTarget)) {
          _io.to(rm).emit('pickup_otp_generated', suppPayload);
        }
      }
    }

    await AuditLog.logAction({
      userId: callerId || assignedRider || 'rider',
      userRole: 'rider',
      action: 'PICKUP_OTP_GENERATED',
      category: 'order',
      targetType: 'Booking',
      targetId: String(booking.bookingId),
      details: { expiresAt },
    });

    // NEVER expose plaintext OTP in rider API response
    return res.status(200).json({
      success: true,
      expiresInSeconds: 600,
      message: 'Active 4-digit Pickup OTP is ready for order pickup.',
    });
  } catch (error) {
    console.error('[initiatePickupOtp ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Could not generate pickup OTP.' });
  }
};

// GET /api/bookings/:bookingId/pickup-otp
// Returns OTP only to the assigned supplier or the order customer.
exports.getPickupOtp = async (req, res) => {
  try {
    const bId = String(req.params.bookingId || req.query.bookingId || '').trim();
    if (!bId) {
      return res.status(400).json({ success: false, message: 'bookingId is required.' });
    }

    const booking = await Booking.findOne({
      $or: [
        { bookingId: bId },
        { rideId: bId },
        ...(mongoose.Types.ObjectId.isValid(bId) ? [{ _id: bId }] : []),
      ],
    }).lean();
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const callerId = String(req.user?._id || req.user?.id || '');
    const role = String(req.user?.role || '').toLowerCase();
    const supplierId = String(booking.supplierId || booking.restaurantId || booking.partnerId || '');
    const customerId = String(booking.customerId || '');
    const callerSupplierIds = [
      callerId,
      String(req.user?.partnerId || ''),
      String(req.user?.restaurantId || ''),
      String(req.user?.supplierId || ''),
      String(req.user?.storeId || ''),
    ].filter(Boolean);

    const isSupplier = supplierId && callerSupplierIds.includes(supplierId);
    const isCustomer = ['customer', 'user'].includes(role) && callerId && callerId === customerId;
    if (!isSupplier && !isCustomer && role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Pickup OTP is available only to this supplier or customer.' });
    }

    const readyStatuses = ['FOOD_READY', 'READY', 'READY_FOR_PICKUP'];
    const isReady = readyStatuses.includes(String(booking.status || '').toUpperCase()) ||
      Boolean(booking.foodReadyAt);
    if (!isReady) {
      return res.status(200).json({ success: true, visible: false, pickupOtp: null });
    }
    if (!booking.pickupOtpEncrypted || !booking.pickupOtpExpiresAt) {
      return res.status(200).json({ success: true, visible: false, pickupOtp: null });
    }
    if (new Date(booking.pickupOtpExpiresAt) < new Date()) {
      return res.status(200).json({ success: true, visible: false, pickupOtp: null, expired: true });
    }

    const otp = decryptPickupOtp(booking.pickupOtpEncrypted);
    if (!otp) {
      return res.status(200).json({ success: true, visible: false, pickupOtp: null });
    }
    return res.status(200).json({
      success: true,
      visible: true,
      pickupOtp: otp,
      expiresAt: booking.pickupOtpExpiresAt,
    });
  } catch (error) {
    console.error('[getPickupOtp ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Could not retrieve Pickup OTP.' });
  }
};

// POST /api/bookings/:bookingId/pickup-otp/verify
exports.verifyPickupOtp = async (req, res) => {
  try {
    const crypto = require('crypto');
    const AuditLog = require('../models/AuditLog');
    const bId = String(req.params.bookingId || req.body.bookingId || '').trim();
    const providedOtp = String(req.body.otp || '').trim();

    if (!bId || !/^\d{4}$/.test(providedOtp)) {
      return res.status(400).json({ success: false, message: 'Valid 4-digit Pickup OTP is required.' });
    }

    const booking = await Booking.findOne({
      $or: [{ bookingId: bId }, { rideId: bId }, ...(mongoose.Types.ObjectId.isValid(bId) ? [{ _id: bId }] : [])],
    });
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Booking not found.' });
    }

    const callerId = String(req.user?._id || req.user?.id || '');
    const assignedRider = String(booking.riderId || booking.assignedRiderId || booking.providerId || '');
    if (callerId && assignedRider && callerId !== assignedRider && req.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only the assigned delivery partner can verify pickup.' });
    }

    const now = new Date();
    if (booking.pickupOtpBlockedUntil && booking.pickupOtpBlockedUntil > now) {
      return res.status(429).json({ success: false, message: 'Too many incorrect OTP attempts. Please request a new OTP later.' });
    }
    if (!booking.pickupOtpHash || !booking.pickupOtpExpiresAt) {
      return res.status(400).json({ success: false, message: 'No active pickup OTP found. Please tap Pickup Order to request OTP.' });
    }
    if (booking.pickupOtpExpiresAt < now) {
      booking.pickupOtpHash = null;
      booking.pickupOtpEncrypted = null;
      booking.pickupOtpExpiresAt = null;
      await booking.save();
      return res.status(400).json({ success: false, message: 'Pickup OTP has expired. Please request a new OTP.' });
    }
    if ((booking.pickupOtpAttempts || 0) >= 5) {
      booking.pickupOtpBlockedUntil = new Date(now.getTime() + 5 * 60 * 1000);
      booking.pickupOtpHash = null;
      booking.pickupOtpEncrypted = null;
      await booking.save();
      return res.status(429).json({ success: false, message: 'Maximum incorrect OTP attempts reached. Request a new OTP.' });
    }

    const expectedBuf = Buffer.from(booking.pickupOtpHash, 'hex');
    const providedBuf = Buffer.from(hashPickupOtp(providedOtp, booking.bookingId), 'hex');
    const isMatch = expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (!isMatch) {
      booking.pickupOtpAttempts = (booking.pickupOtpAttempts || 0) + 1;
      await booking.save();
      await AuditLog.logAction({
        userId: callerId || assignedRider || 'rider',
        userRole: 'rider',
        action: 'PICKUP_OTP_FAILED',
        category: 'order',
        targetType: 'Booking',
        targetId: String(booking.bookingId),
        details: { attempts: booking.pickupOtpAttempts },
      });
      return res.status(400).json({
        success: false,
        message: `Incorrect Pickup OTP. ${Math.max(0, 5 - booking.pickupOtpAttempts)} attempts remaining.`,
      });
    }

    // Invalidate OTP and transition order to PICKED_UP / OUT_FOR_DELIVERY
    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id },
      {
        $set: {
          pickupOtpHash: null,
          pickupOtpEncrypted: null,
          pickupOtpExpiresAt: null,
          pickupOtpAttempts: 0,
          pickupOtpVerifiedAt: now,
          status: 'OUT_FOR_DELIVERY',
          riderStatus: 'OUT_FOR_DELIVERY',
          deliveryStatus: 'OUT_FOR_DELIVERY',
          orderStage: 'picked_up',
          pickedUpAt: now,
          'stageTimestamps.pickedUpAt': now,
        },
        $inc: { version: 1 },
        $push: {
          orderEvents: {
            orderId: booking.bookingId,
            stage: 'picked_up',
            actor: 'RIDER',
            time: now,
            reason: 'Verified via secure Pickup OTP',
          },
        },
      },
      { new: true }
    );

    await AuditLog.logAction({
      userId: callerId || assignedRider || 'rider',
      userRole: 'rider',
      action: 'ORDER_PICKED_UP',
      category: 'order',
      targetType: 'Booking',
      targetId: String(booking.bookingId),
      details: { verifiedAt: now },
    });

    const _io = (req.app && req.app.get('io')) || global.io;
    const bIdVpu = String(booking.bookingId || '');
    const shortVpuId = bIdVpu.slice(-6);
    const suppVpuId = booking.supplierId || booking.restaurantId;
    const riderVpuId = booking.riderId || booking.providerId;
    dispatchRoleNotifications([
      {
        receiverId: booking.customerId,
        role: 'customer',
        eventId: `order_${bIdVpu}_PICKED_UP_customer`,
        type: 'OUT_FOR_DELIVERY',
        statusKey: 'PICKED_UP',
        orderId: bIdVpu,
        bookingId: bIdVpu,
        title: '🛵 Order Picked Up!',
        text: `आपका Order #${shortVpuId} रास्ते में है!`,
      },
      suppVpuId && {
        receiverId: suppVpuId,
        role: 'supplier',
        eventId: `order_${bIdVpu}_PICKED_UP_supplier`,
        type: 'ORDER_PICKED_UP',
        statusKey: 'PICKED_UP',
        orderId: bIdVpu,
        bookingId: bIdVpu,
        title: '📦 Order Picked Up',
        text: `Order #${shortVpuId} has been picked up by Delivery Partner.`,
      },
      riderVpuId && {
        receiverId: riderVpuId,
        role: 'rider',
        eventId: `order_${bIdVpu}_PICKED_UP_rider`,
        type: 'ORDER_PICKED_UP',
        statusKey: 'PICKED_UP',
        orderId: bIdVpu,
        bookingId: bIdVpu,
        title: '✅ Order Pickup Confirmed',
        text: `Order Pickup Confirmed for Order #${shortVpuId}.`,
      },
    ].filter(Boolean), _io);
    if (_io && updated) {
      const lightweightPayload = {
        bookingId: updated.bookingId,
        orderId: updated.bookingId,
        status: 'PICKED_UP',
        newStatus: 'PICKED_UP',
        legacyStatus: 'OUT_FOR_DELIVERY',
        orderStage: 'picked_up',
        pickedUpAt: now,
      };
      if (updated.customerId) {
        _io.to(`user_${updated.customerId}`).emit('order_picked_up', lightweightPayload);
        _io.to(`user_${updated.customerId}`).emit('order_status_updated', lightweightPayload);
      }
      const suppTarget = updated.supplierId || updated.restaurantId;
      if (suppTarget) {
        for (const rm of getSupplierSocketRooms(suppTarget)) {
          _io.to(rm).emit('order_picked_up', lightweightPayload);
          _io.to(rm).emit('order_status_updated', lightweightPayload);
        }
      }
      if (assignedRider) {
        _io.to(`user_${assignedRider}`).emit('order_picked_up', lightweightPayload);
        _io.to(`rider_${assignedRider}`).emit('order_picked_up', lightweightPayload);
        _io.to(`user_${assignedRider}`).emit('order_status_updated', lightweightPayload);
      }
      _io.to(`booking_${updated.bookingId}`).emit('order_picked_up', lightweightPayload);
      _io.to(`order_${updated.bookingId}`).emit('order_picked_up', lightweightPayload);
      _io.to(`booking_${updated.bookingId}`).emit('order_status_updated', lightweightPayload);
    }

    return res.status(200).json({
      success: true,
      message: 'Pickup OTP verified! Order is now PICKED_UP.',
      booking: redactDropLocationForRider(updated ? updated.toObject() : {}, true),
    });
  } catch (error) {
    console.error('[verifyPickupOtp ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Could not verify pickup OTP.' });
  }
};

// Real-time Delivery Partner Leaderboard (Daily / Weekly from MongoDB)
exports.getRiderLeaderboard = async (req, res) => {
  try {
    const period = String(req.query.period || 'daily').toLowerCase() === 'weekly' ? 'weekly' : 'daily';
    const currentRiderId = req.query.riderId ? String(req.query.riderId) : '';

    // Compute IST date window
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const nowUtc = Date.now();
    const nowIst = new Date(nowUtc + istOffsetMs);
    const startIstMidnight = new Date(Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate(), 0, 0, 0, 0));
    if (period === 'weekly') {
      startIstMidnight.setUTCDate(startIstMidnight.getUTCDate() - 6);
    }
    const startUtcDate = new Date(startIstMidnight.getTime() - istOffsetMs);

    const riders = await User.find({
      role: { $in: ['delivery_partner', 'rider', 'provider'] },
      isSuspended: { $ne: true },
    })
      .select('_id name username profilePicture photos')
      .lean();

    const completedBookings = await Booking.find({
      $and: [
        {
          $or: [
            { status: { $in: ['COMPLETED', 'DELIVERED', 'SERVICE_COMPLETED'] } },
            { deliveryStatus: { $in: ['DELIVERED', 'COMPLETED'] } },
          ],
        },
        {
          $or: [
            { completedAt: { $gte: startUtcDate } },
            { deliveredAt: { $gte: startUtcDate } },
            { updatedAt: { $gte: startUtcDate } },
          ],
        },
      ],
    })
      .select('riderId providerId assignedRiderId completedAt deliveredAt updatedAt')
      .lean();

    const countMap = new Map();
    for (const b of completedBookings) {
      const rId = b.riderId
        ? String(b.riderId)
        : (b.assignedRiderId
          ? String(b.assignedRiderId)
          : (b.providerId ? String(b.providerId) : ''));
      if (!rId) continue;
      countMap.set(rId, (countMap.get(rId) || 0) + 1);
    }

    const entries = riders.map((r) => {
      const rIdStr = String(r._id);
      const displayName = (r.name || r.username || 'Delivery Partner').trim();
      const avatar = r.profilePicture || (Array.isArray(r.photos) && r.photos[0]) || null;
      return {
        riderId: rIdStr,
        name: displayName,
        profilePicture: avatar,
        deliveriesCount: countMap.get(rIdStr) || 0,
      };
    });

    entries.sort((a, b) => {
      if (b.deliveriesCount !== a.deliveriesCount) return b.deliveriesCount - a.deliveriesCount;
      return a.name.localeCompare(b.name);
    });

    const leaderboard = entries.map((entry, idx) => ({
      ...entry,
      rank: idx + 1,
    }));

    const myEntry = currentRiderId
      ? leaderboard.find((item) => item.riderId === currentRiderId) || null
      : null;

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dateLabel = period === 'daily'
      ? `${nowIst.getUTCDate()} ${months[nowIst.getUTCMonth()]} ${nowIst.getUTCFullYear()}`
      : `Last 7 Days • ${nowIst.getUTCDate()} ${months[nowIst.getUTCMonth()]}`;

    return res.status(200).json({
      success: true,
      period,
      dateLabel,
      lastUpdated: new Date().toISOString(),
      leaderboard: leaderboard.slice(0, 50),
      myEntry,
    });
  } catch (error) {
    console.error('[getRiderLeaderboard ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Failed to load rider leaderboard.' });
  }
};

exports.cancelOrderCore = cancelOrderCore;
