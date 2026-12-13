const CANONICAL_ORDER_STATUSES = {
  NEW: 'NEW',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
};

function toCanonicalOrderStatus(rawStatus) {
  const s = String(rawStatus || '').toUpperCase().trim();
  if (!s) return CANONICAL_ORDER_STATUSES.NEW;

  if (
    s.includes('CANCEL') ||
    s.includes('DECLIN') ||
    s === 'NO_RESPONSE' ||
    s === 'TIMEOUT' ||
    s === 'EXPIRED' ||
    s === 'REJECTED'
  ) {
    return CANONICAL_ORDER_STATUSES.CANCELLED;
  }

  if (s === 'DELIVERED' || s === 'COMPLETED' || s === 'SERVICE_COMPLETED' || s === 'DELIVERED_SUCCESSFULLY') {
    return CANONICAL_ORDER_STATUSES.DELIVERED;
  }

  if (
    s === 'PICKED_UP' ||
    s === 'FOOD_PICKED_UP' ||
    s === 'OUT_FOR_DELIVERY' ||
    s === 'IN_TRANSIT' ||
    s === 'STARTED' ||
    s === 'SERVICE_STARTED' ||
    s === 'REACHED_CUSTOMER' ||
    s === 'ARRIVED_AT_DROP'
  ) {
    return CANONICAL_ORDER_STATUSES.PICKED_UP;
  }

  if (s === 'READY' || s === 'FOOD_READY' || s === 'READY_FOR_PICKUP' || s === 'ORDER_READY') {
    return CANONICAL_ORDER_STATUSES.READY;
  }

  if (
    s === 'ACCEPTED' ||
    s === 'PREPARING' ||
    s === 'PACKING' ||
    s === 'RESTAURANT_ACCEPTED' ||
    s === 'PROVIDER_ACCEPTED' ||
    s === 'RIDER_ASSIGNED' ||
    s === 'REACHED_RESTAURANT' ||
    s === 'PROVIDER_ARRIVED'
  ) {
    return CANONICAL_ORDER_STATUSES.ACCEPTED;
  }

  return CANONICAL_ORDER_STATUSES.NEW;
}

module.exports = {
  CANONICAL_ORDER_STATUSES,
  toCanonicalOrderStatus,
};
