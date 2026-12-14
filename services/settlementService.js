// backend 3/services/settlementService.js
/**
 * RIDE HUB CENTRALIZED CANCELLATION & SETTLEMENT SERVICE (Module 11)
 * Enforces strict production cancellation rules:
 * - Cancellation does not add a second rider credit after the ₹20 acceptance bonus
 * - Supplier penalties are posted once per accepted order
 */

const { postOrderWalletTransaction } = require('./walletService');

// Haversine formula to compute verified GPS distance in KM
function calculateGpsDistanceKm(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);
  if (isNaN(nLat1) || isNaN(nLon1) || isNaN(nLat2) || isNaN(nLon2)) return 0;
  if ((nLat1 === 0 && nLon1 === 0) || (nLat2 === 0 && nLon2 === 0)) return 0;

  const R = 6371; // Earth radius in km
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
 * Calculates and processes cancellation settlement according to Module 11 rules.
 */
async function processCancellationSettlement(booking, options = {}) {
  const {
    cancelledBy = 'CUSTOMER',
    cancellationReason = 'Customer Cancelled',
    riderCurrentCoords = null,
    previousStatus = '',
    previousRiderStatus = '',
  } = options;

  const prevStatus = String(previousStatus || booking.status || '').toUpperCase();
  const prevRiderStatus = String(previousRiderStatus || booking.riderStatus || '').toUpperCase();
  const orderTotal = Number(booking.price || booking.totalAmount || 0);
  const isPaid = (
    booking.paymentStatus === 'PAID' ||
    booking.paymentStatus === 'COMPLETED' ||
    booking.paymentMethod === 'online' ||
    booking.paymentMethod === 'wallet'
  );

  const supplierIdForCheck = booking.restaurantId || booking.partnerId || booking.supplierId;
  const rawAssigned =
    booking.riderId ||
    booking.assignedRiderId ||
    (booking.acceptedBy ? booking.acceptedBy.riderId : null) ||
    (booking.providerId && (!supplierIdForCheck || String(booking.providerId) !== String(supplierIdForCheck)) ? booking.providerId : null);
  const assignedRiderId = rawAssigned || null;
  const hasAssignedRider = Boolean(assignedRiderId && String(assignedRiderId) !== 'undefined' && String(assignedRiderId) !== 'null');

  let customerRefund = 0;
  let riderCompensation = 0;
  let refundStatus = 'NOT_APPLICABLE';
  let isNonRefundable = false;
  let caseCode = 'DEFAULT_CANCELLATION';
  let caseDescription = '';
  let distanceKmTraveled = 0;

  // Determine stage conditions
  const isRiderAtStore = (
    prevRiderStatus === 'REACHED_RESTAURANT' ||
    prevRiderStatus === 'AT_STORE' ||
    prevStatus === 'REACHED_RESTAURANT' ||
    prevStatus === 'PROVIDER_ARRIVED'
  );

  const isFoodReady = (
    ['FOOD_READY', 'READY', 'READY_FOR_PICKUP', 'PACKED'].includes(prevStatus) ||
    ['FOOD_READY', 'READY', 'READY_FOR_PICKUP'].includes(prevRiderStatus)
  );

  const isPickedUpOrInTransit = (
    ['OUT_FOR_DELIVERY', 'FOOD_PICKED_UP', 'STARTED', 'IN_TRANSIT', 'ON_THE_WAY', 'PICKED_UP'].includes(prevStatus) ||
    ['OUT_FOR_DELIVERY', 'FOOD_PICKED_UP', 'PICKED_UP'].includes(prevRiderStatus)
  );

  // ────────────────────────────────────────────────────────────
  // CASE A: Rider at restaurant, but order not ready yet
  // ────────────────────────────────────────────────────────────
  if (isRiderAtStore && !isFoodReady && !isPickedUpOrInTransit) {
    caseCode = 'CASE_A_RIDER_AT_STORE_FOOD_NOT_READY';
    caseDescription = 'Rider reached the store before cancellation. Customer gets a full item refund; no second rider credit is added.';
    customerRefund = isPaid ? orderTotal : 0;
    refundStatus = isPaid ? 'REFUND_PROCESSED' : 'NOT_APPLICABLE';
    isNonRefundable = false;
    riderCompensation = hasAssignedRider ? 20 : 0;
  }
  // ────────────────────────────────────────────────────────────
  // CASE B: Restaurant has marked order ready
  // ────────────────────────────────────────────────────────────
  else if (isFoodReady && !isPickedUpOrInTransit) {
    caseCode = 'CASE_B_RESTAURANT_ORDER_READY';
    caseDescription = 'Restaurant already prepared the order. Customer receives ₹0 refund; no second rider credit is added.';
    customerRefund = 0;
    refundStatus = 'NO_REFUND';
    isNonRefundable = true;
    riderCompensation = hasAssignedRider ? 20 : 0;
  }
  // ────────────────────────────────────────────────────────────
  // CASE C & D: Rider picked up order and in transit towards customer location
  // ────────────────────────────────────────────────────────────
  else if (isPickedUpOrInTransit) {
    caseCode = 'CASE_C_IN_TRANSIT_GPS_VERIFIED_DISTANCE';
    caseDescription = 'Order was in transit towards customer location. Customer receives ₹0 refund; no second rider credit is added.';
    customerRefund = 0;
    refundStatus = 'NO_REFUND';
    isNonRefundable = true;

    // Calculate verified GPS route distance
    const storeLat = Number(booking.pickupLatitude || booking.restaurantLatitude || 0);
    const storeLon = Number(booking.pickupLongitude || booking.restaurantLongitude || 0);

    let currentLat = null;
    let currentLon = null;

    if (riderCurrentCoords && riderCurrentCoords.latitude && riderCurrentCoords.longitude) {
      currentLat = Number(riderCurrentCoords.latitude);
      currentLon = Number(riderCurrentCoords.longitude);
    } else if (booking.riderLocationCoords && booking.riderLocationCoords.latitude) {
      currentLat = Number(booking.riderLocationCoords.latitude);
      currentLon = Number(booking.riderLocationCoords.longitude);
    }

    if (storeLat && storeLon && currentLat && currentLon) {
      distanceKmTraveled = calculateGpsDistanceKm(storeLat, storeLon, currentLat, currentLon);
    }

    // MODULE 04 Rule: Rider compensated by verified distance traveled @ ₹10/KM
    // Minimum guarantee: ₹20
    const calculatedPay = Math.round(distanceKmTraveled * 10);
    riderCompensation = Math.max(20, calculatedPay);
  }
  // ────────────────────────────────────────────────────────────
  // Default: Cancelled before store/rider accepted
  // ────────────────────────────────────────────────────────────
  else {
    caseCode = 'CASE_BEFORE_ACCEPTANCE';
    caseDescription = 'Cancelled before preparation or dispatch. No rider acceptance bonus applies before acceptance.';
    customerRefund = isPaid ? orderTotal : 0;
    refundStatus = isPaid ? 'REFUND_PROCESSED' : 'NOT_APPLICABLE';
    isNonRefundable = false;
    riderCompensation = (hasAssignedRider && cancelledBy !== 'RIDER') ? 20 : 0;
  }

  // The acceptance bonus is the rider's full ₹20 payment for an accepted order.
  // Cancellation must not post a second rider credit.
  let riderPaidNow = false;
  let supplierPenaltyPaidNow = false;
  let supplierPenaltyTransactionId = null;

  const orderIdStr = String(booking.bookingId || booking._id || '');
  const supplierIdempotencyKey = `supplier_cancellation_penalty:${orderIdStr}`;
  const isSupplierCanceller = (
    cancelledBy === 'STORE' ||
    cancelledBy === 'SUPPLIER' ||
    cancelledBy === 'RESTAURANT' ||
    cancelledBy === 'PARTNER'
  );
  const isCustomerCanceller = ['CUSTOMER', 'USER', 'CLIENT'].includes(cancelledBy);
  const supplierId = booking.restaurantId || booking.partnerId || booking.supplierId;
  const isPostAcceptanceCancellation =
    hasAssignedRider &&
    Boolean(booking.riderId || booking.assignedRiderId || booking.acceptedBy?.riderId) &&
    (isSupplierCanceller || isCustomerCanceller);
  const shouldChargeSupplier = Boolean(supplierId && isPostAcceptanceCancellation);
  riderCompensation = 0;

  if (shouldChargeSupplier) {
    try {
      const result = await postOrderWalletTransaction({
        userId: supplierId,
        bookingId: orderIdStr,
        idempotencyKey: supplierIdempotencyKey,
        role: 'supplier',
        type: 'cancellation_penalty',
        amount: -20,
        description: 'Cancellation Penalty - Order Cancelled -₹20',
        meta: { penalty: 20, cancelledBy, assignedRiderId },
      });
      supplierPenaltyTransactionId = result.transaction?._id ? String(result.transaction._id) : null;
      supplierPenaltyPaidNow = true;
      if (!result.duplicate) {
        console.log(`⚠️ [SUPPLIER PENALTY] Deducted ₹20 from supplier ${supplierId} for Order #${orderIdStr}`);
        if (global.io) {
          const suppPayload = {
            supplierId,
            penalty: 20,
            orderId: orderIdStr,
            message: 'Cancellation Penalty: ₹20 deducted.',
            timestamp: new Date(),
          };
          global.io.to(`user:${supplierId}:supplier`).emit('supplier_cancellation_penalty', suppPayload);
          global.io.to(`user:${supplierId}:supplier`).emit('wallet_updated', suppPayload);
          global.io.to(`restaurant_${supplierId}`).emit('supplier_cancellation_penalty', suppPayload);
          global.io.to(`supplier_${supplierId}`).emit('supplier_cancellation_penalty', suppPayload);
          global.io.to(String(supplierId)).emit('supplier_cancellation_penalty', suppPayload);
        }
      }
    } catch (suppErr) {
      console.error('❌ [SUPPLIER PENALTY ERROR]:', suppErr.message);
      throw suppErr;
    }
  }

  // Build centralized settlement audit record
  const settlementRecord = {
    caseCode,
    caseDescription,
    cancelledBy,
    cancellationReason,
    settledAt: new Date(),
    orderTotal,
    customerPaid: isPaid ? orderTotal : 0,
    customerRefund,
    refundStatus,
    isNonRefundable,
    riderId: assignedRiderId || null,
    riderCompensation,
    riderCompensationPaid: booking.riderCompensationPaid || riderPaidNow,
    supplierId: supplierId || null,
    supplierPenaltyDeducted: booking.supplierPenaltyDeducted || supplierPenaltyPaidNow,
    supplierPenaltyAmount: supplierPenaltyPaidNow ? 20 : (booking.supplierPenaltyAmount || 0),
    distanceKmTraveled,
    ledgerTransactionId: null,
    supplierPenaltyTransactionId,
  };

  return settlementRecord;
}

module.exports = {
  calculateGpsDistanceKm,
  processCancellationSettlement,
};
