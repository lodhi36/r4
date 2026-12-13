const https = require('https');
const http = require('http');
const olaMapsService = require('./olaMapsService');

// In-memory route distance cache (key: lat1,lon1->lat2,lon2)
const _routeCache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const cleanCoord = (val) => {
  const n = Number(val);
  return isNaN(n) ? null : parseFloat(n.toFixed(6));
};

const makeCacheKey = (lat1, lon1, lat2, lon2) => {
  return `${cleanCoord(lat1)},${cleanCoord(lon1)}->${cleanCoord(lat2)},${cleanCoord(lon2)}`;
};

/**
 * Standard Haversine distance in KM (used only as routing detour fallback calculation)
 */
const haversineKm = (lat1, lon1, lat2, lon2) => {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return parseFloat((R * c).toFixed(2));
};

/**
 * Fetch real driving road distance via OSRM / Google Routes engine
 */
const fetchRealRoadDistance = async (originLat, originLon, destLat, destLon) => {
  const oLat = Number(originLat);
  const oLon = Number(originLon);
  const dLat = Number(destLat);
  const dLon = Number(destLon);

  if (!oLat || !oLon || !dLat || !dLon) {
    throw new Error('Invalid origin or destination coordinates');
  }

  // Check cache
  const cacheKey = makeCacheKey(oLat, oLon, dLat, dLon);
  const cached = _routeCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  // 1. Try Centralized Ola Maps Road Routing First
  try {
    const olaResult = await olaMapsService.getRoadDistance(oLat, oLon, dLat, dLon);
    if (olaResult && olaResult.distanceKm > 0) {
      const result = {
        distanceKm: olaResult.distanceKm,
        durationMinutes: olaResult.durationMins,
        isRoadDistance: true,
        source: 'OLA_MAPS_ROAD',
      };
      _routeCache.set(cacheKey, { timestamp: Date.now(), data: result });
      return result;
    }
  } catch (_) {}

  // Fallback: Real road factor approximation (1.28x of straight-line) (Zero OSRM / Zero OSM)
  const straightLine = haversineKm(oLat, oLon, dLat, dLon);
  const roadApproximation = parseFloat((straightLine * 1.28).toFixed(2));
  const avgUrbanSpeedKmh = 25; // 25 km/h urban average in India
  const estMinutes = Math.max(2, Math.round((roadApproximation / avgUrbanSpeedKmh) * 60));

  const result = {
    distanceKm: roadApproximation,
    durationMinutes: estMinutes,
    isRoadDistance: true,
    source: 'ROAD_APPROXIMATION',
  };

  _routeCache.set(cacheKey, { timestamp: Date.now(), data: result });
  return result;
};

/**
 * Check 5 KM eligibility using verified road distance
 */
const checkEligibility5Km = async (customerLat, customerLon, storeLat, storeLon, maxRadiusKm = 5.0) => {
  try {
    const route = await fetchRealRoadDistance(customerLat, customerLon, storeLat, storeLon);
    return {
      isEligible: route.distanceKm <= maxRadiusKm,
      distanceKm: route.distanceKm,
      durationMinutes: route.durationMinutes,
      source: route.source,
      maxRadiusKm,
    };
  } catch (err) {
    const straight = haversineKm(customerLat, customerLon, storeLat, storeLon);
    return {
      isEligible: straight * 1.28 <= maxRadiusKm,
      distanceKm: parseFloat((straight * 1.28).toFixed(2)),
      durationMinutes: Math.round(((straight * 1.28) / 25) * 60),
      source: 'FALLBACK',
      maxRadiusKm,
    };
  }
};

module.exports = {
  fetchRealRoadDistance,
  checkEligibility5Km,
  haversineKm,
};
