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

  // Strict Module 11 + User Rules:
  // - Accept confirms ₹20 in rider's pocket (one-time per bookingId).
  // - If User cancels after rider accepted: Rider keeps ₹20 (no supplier penalty).
  // - If Supplier cancels after rider accepted: Supplier pays -₹20 penalty (once per bookingId),
  //   and Rider receives ₹20 total (never doubled if ₹20 accept confirmation already exists).
  // - If Rider cancels/denies: No ₹20 for rider, no penalty for supplier.
  const Transaction = require('../models/Transaction');
  const { getAuthoritativeWalletSummary } = require('./walletService');

  let riderPaidNow = false;
  let riderTransactionId = null;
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
  const isRiderCanceller = ['RIDER', 'DRIVER', 'DELIVERY_PARTNER'].includes(cancelledBy);
  const supplierId = booking.restaurantId || booking.partnerId || booking.supplierId;
  const isPostAcceptanceCancellation =
    hasAssignedRider &&
    Boolean(booking.riderId || booking.assignedRiderId || booking.acceptedBy?.riderId);

  // 1. If Rider cancelled after accept, reverse their ₹20 acceptance confirmation & do not pay them
  if (isRiderCanceller && isPostAcceptanceCancellation && assignedRiderId) {
    riderCompensation = 0;
    try {
      const bonusTx = await Transaction.findOne({
        userId: String(assignedRiderId),
        bookingId: orderIdStr,
        type: 'order_accept_bonus',
        status: 'completed',
      }).lean();
      if (bonusTx) {
        await postOrderWalletTransaction({
          userId: assignedRiderId,
          bookingId: orderIdStr,
          idempotencyKey: `rider_accept_reversal:${orderIdStr}:${assignedRiderId}`,
          role: 'rider',
          type: 'order_accept_reversal',
          amount: -Math.abs(Number(bonusTx.amount) || 20),
          description: `Order Cancelled by Rider - Acceptance ₹20 Reversed (#${orderIdStr.slice(-6)})`,
          meta: { cancelledBy, reason: cancellationReason },
        });
      }
      await getAuthoritativeWalletSummary({ userId: String(assignedRiderId), role: 'rider' }).catch(() => null);
    } catch (revErr) {
      console.error('❌ [RIDER REVERSAL ERROR]:', revErr.message);
    }
  }

  // 2. If User or Supplier cancelled after Rider accepted, guarantee Rider gets ₹20 exactly once
  const shouldGuaranteeRider20 = Boolean(
    assignedRiderId &&
    isPostAcceptanceCancellation &&
    (isSupplierCanceller || isCustomerCanceller)
  );

  if (shouldGuaranteeRider20) {
    riderCompensation = 20;
    try {
      const existingRiderCredits = await Transaction.find({
        userId: String(assignedRiderId),
        bookingId: orderIdStr,
        type: { $in: ['order_accept_bonus', 'order_accept_reversal', 'cancellation_compensation'] },
        status: 'completed',
      }).lean();
      let netCredited = 0;
      let firstTxId = null;
      for (const tx of existingRiderCredits) {
        if (!firstTxId && tx._id) firstTxId = String(tx._id);
        if (tx.type === 'order_accept_reversal') netCredited -= Math.abs(Number(tx.amount) || 0);
        else netCredited += Math.abs(Number(tx.amount) || 0);
      }

      if (netCredited >= 20) {
        // Rider already has ₹20 confirmed on accept — do NOT double credit
        riderPaidNow = true;
        riderTransactionId = firstTxId;
      } else {
        const compResult = await postOrderWalletTransaction({
          userId: assignedRiderId,
          bookingId: orderIdStr,
          idempotencyKey: `rider_cancel_comp:${orderIdStr}:${assignedRiderId}`,
          role: 'rider',
          type: 'cancellation_compensation',
          amount: 20,
          description: isSupplierCanceller
            ? `Store Cancelled After Accept - Compensation +₹20 (#${orderIdStr.slice(-6)})`
            : `Order Cancelled After Accept - Guaranteed +₹20 (#${orderIdStr.slice(-6)})`,
          meta: { compensation: 20, cancelledBy, supplierId },
        });
        riderTransactionId = compResult.transaction?._id ? String(compResult.transaction._id) : null;
        riderPaidNow = true;
      }

      const riderSummary = await getAuthoritativeWalletSummary({ userId: String(assignedRiderId), role: 'rider' }).catch(() => null);
      if (global.io && riderSummary) {
        const riderWalletPayload = {
          userId: String(assignedRiderId),
          bookingId: orderIdStr,
          orderId: orderIdStr,
          isAuthoritativeTotal: true,
          availableBalance: riderSummary.availableBalance,
          pocketBalance: riderSummary.availableBalance,
          walletBalance: riderSummary.availableBalance,
          totalEarnings: riderSummary.totalEarnings,
          earningsList: riderSummary.earningsList,
          message: 'Order cancelled after accept: ₹20 confirmed in your pocket.',
        };
        global.io.to(`user_${assignedRiderId}`).emit('earnings_updated', riderWalletPayload);
        global.io.to(`user_${assignedRiderId}`).emit('wallet_updated', riderWalletPayload);
        global.io.to(`rider_${assignedRiderId}`).emit('earnings_updated', riderWalletPayload);
        global.io.to(`rider_${assignedRiderId}`).emit('wallet_updated', riderWalletPayload);
      }
    } catch (riderErr) {
      console.error('❌ [RIDER COMPENSATION ERROR]:', riderErr.message);
      throw riderErr;
    }
  } else if (!isRiderCanceller) {
    riderCompensation = 0;
  }

  // 3. Supplier ₹20 penalty ONLY when Supplier cancels after Rider accepted
  const shouldChargeSupplier = Boolean(supplierId && isPostAcceptanceCancellation && isSupplierCanceller);

  if (shouldChargeSupplier) {
    try {
      const result = await postOrderWalletTransaction({
        userId: supplierId,
        bookingId: orderIdStr,
        idempotencyKey: supplierIdempotencyKey,
        role: 'supplier',
        type: 'cancellation_penalty',
        amount: -20,
        description: `Cancellation Penalty - Store Cancelled After Rider Accept -₹20 (#${orderIdStr.slice(-6)})`,
        meta: { penalty: 20, cancelledBy, assignedRiderId },
      });
      supplierPenaltyTransactionId = result.transaction?._id ? String(result.transaction._id) : null;
      supplierPenaltyPaidNow = true;
      const suppSummary = await getAuthoritativeWalletSummary({ userId: String(supplierId), role: 'supplier' }).catch(() => null);
      if (global.io) {
        const suppPayload = {
          supplierId: String(supplierId),
          userId: String(supplierId),
          penalty: 20,
          orderId: orderIdStr,
          bookingId: orderIdStr,
          isAuthoritativeTotal: Boolean(suppSummary),
          availableBalance: suppSummary?.availableBalance,
          pocketBalance: suppSummary?.availableBalance,
          walletBalance: suppSummary?.availableBalance,
          totalEarnings: suppSummary?.totalEarnings,
          message: 'Cancellation Penalty: ₹20 deducted (credited to rider).',
          timestamp: new Date(),
        };
        global.io.to(`user_${supplierId}`).emit('supplier_cancellation_penalty', suppPayload);
        global.io.to(`user_${supplierId}`).emit('wallet_updated', suppPayload);
        global.io.to(`user_${supplierId}`).emit('earnings_updated', suppPayload);
        global.io.to(`user:${supplierId}:supplier`).emit('supplier_cancellation_penalty', suppPayload);
        global.io.to(`user:${supplierId}:supplier`).emit('wallet_updated', suppPayload);
        global.io.to(`restaurant_${supplierId}`).emit('supplier_cancellation_penalty', suppPayload);
        global.io.to(`supplier_${supplierId}`).emit('supplier_cancellation_penalty', suppPayload);
        global.io.to(String(supplierId)).emit('supplier_cancellation_penalty', suppPayload);
      }
      if (!result.duplicate) {
        console.log(`⚠️ [SUPPLIER PENALTY] Deducted ₹20 from supplier ${supplierId} for Order #${orderIdStr}`);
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
    ledgerTransactionId: riderTransactionId,
    supplierPenaltyTransactionId,
  };

  return settlementRecord;
}

module.exports = {
  calculateGpsDistanceKm,
  processCancellationSettlement,
};
