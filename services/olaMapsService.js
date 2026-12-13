/**
 * Unified Ola Maps Service - RideHub Backend
 * Centralizes all Geocoding, Reverse Geocoding, Routing and Distance Matrix operations.
 * Reads API Key from process.env.OLA_MAPS_API_KEY with graceful fallback and in-memory caching.
 */

const axios = require('axios');

const OLA_MAPS_BASE_URL = 'https://api.olamaps.io';
const API_KEY = process.env.OLA_MAPS_API_KEY || 'mjtBVYBi8g7MxQMmZCa53QOYCq2beDxhHds9vANS';

// In-Memory cache for geocoding and road distances (prevents duplicate API hits)
const distanceCache = new Map();
const geocodeCache = new Map();

/**
 * Calculate road distance and duration between two GPS points via Ola Maps Routing API
 * @param {number} originLat 
 * @param {number} originLon 
 * @param {number} destLat 
 * @param {number} destLon 
 * @returns {Promise<{ distanceKm: number, durationMins: number, source: string }>}
 */
async function getRoadDistance(originLat, originLon, destLat, destLon) {
  const oLat = Number(originLat);
  const oLon = Number(originLon);
  const dLat = Number(destLat);
  const dLon = Number(destLon);

  if (!oLat || !oLon || !dLat || !dLon) {
    return { distanceKm: 0, durationMins: 0, source: 'invalid_coords' };
  }

  const cacheKey = `${oLat.toFixed(4)},${oLon.toFixed(4)}_${dLat.toFixed(4)},${dLon.toFixed(4)}`;
  if (distanceCache.has(cacheKey)) {
    const cached = distanceCache.get(cacheKey);
    if (Date.now() - cached.timestamp < 3600000) { // 1 hr cache
      return cached.data;
    }
  }

  // Straight-line Haversine fallback calculation
  const straightLineKm = haversineKm(oLat, oLon, dLat, dLon);

  try {
    const url = `${OLA_MAPS_BASE_URL}/routing/v1/directions`;
    const response = await axios.get(url, {
      params: {
        origin: `${oLat},${oLon}`,
        destination: `${dLat},${dLon}`,
        api_key: API_KEY,
      },
      timeout: 3000,
    });

    const route = response.data?.routes?.[0];
    if (route) {
      const distanceMeters = route.legs?.[0]?.distance || route.distance || 0;
      const durationSeconds = route.legs?.[0]?.duration || route.duration || 0;
      const distanceKm = parseFloat((distanceMeters / 1000).toFixed(2));
      const durationMins = Math.round(durationSeconds / 60);

      const result = { distanceKm, durationMins, source: 'ola_maps' };
      distanceCache.set(cacheKey, { timestamp: Date.now(), data: result });
      return result;
    }
  } catch (err) {
    // Graceful fallback to estimated road distance (Haversine * 1.25 road curvature factor)
  }

  const estimatedRoadKm = parseFloat((straightLineKm * 1.25).toFixed(2));
  const estimatedMins = Math.max(5, Math.round(estimatedRoadKm * 3));
  const fallbackResult = { distanceKm: estimatedRoadKm, durationMins: estimatedMins, source: 'estimated' };
  distanceCache.set(cacheKey, { timestamp: Date.now(), data: fallbackResult });
  return fallbackResult;
}

/**
 * Reverse Geocode: Get address string from latitude and longitude
 */
async function reverseGeocode(lat, lon) {
  const latitude = Number(lat);
  const longitude = Number(lon);
  if (!latitude || !longitude) return 'Unknown Location';

  const cacheKey = `${latitude.toFixed(4)},${longitude.toFixed(4)}`;
  if (geocodeCache.has(cacheKey)) {
    return geocodeCache.get(cacheKey);
  }

  try {
    const url = `${OLA_MAPS_BASE_URL}/places/v1/reverse-geocode`;
    const res = await axios.get(url, {
      params: {
        latlng: `${latitude},${longitude}`,
        api_key: API_KEY,
      },
      timeout: 3000,
    });

    const formattedAddress = res.data?.results?.[0]?.formatted_address || res.data?.formatted_address;
    if (formattedAddress) {
      geocodeCache.set(cacheKey, formattedAddress);
      return formattedAddress;
    }
  } catch (_) {}

  return `Location (${latitude.toFixed(4)}, ${longitude.toFixed(4)})`;
}

/**
 * Forward Geocode: Get latitude and longitude from address
 */
async function forwardGeocode(address) {
  if (!address || typeof address !== 'string') return null;
  const cleanAddr = address.trim();
  if (geocodeCache.has(cleanAddr)) return geocodeCache.get(cleanAddr);

  try {
    const url = `${OLA_MAPS_BASE_URL}/places/v1/geocode`;
    const res = await axios.get(url, {
      params: {
        address: cleanAddr,
        api_key: API_KEY,
      },
      timeout: 3000,
    });

    const location = res.data?.geocodingResults?.[0]?.geometry?.location;
    if (location && location.lat && location.lng) {
      const result = { latitude: location.lat, longitude: location.lng, address: cleanAddr };
      geocodeCache.set(cleanAddr, result);
      return result;
    }
  } catch (_) {}

  return null;
}

/**
 * Places Autocomplete Search with 500ms debounce support
 */
async function autocompleteSearch(query) {
  if (!query || query.trim().length < 2) return [];

  try {
    const url = `${OLA_MAPS_BASE_URL}/places/v1/autocomplete`;
    const res = await axios.get(url, {
      params: {
        input: query.trim(),
        api_key: API_KEY,
      },
      timeout: 3000,
    });

    return res.data?.predictions || [];
  } catch (_) {
    return [];
  }
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return parseFloat((R * c).toFixed(2));
}

module.exports = {
  getRoadDistance,
  reverseGeocode,
  forwardGeocode,
  autocompleteSearch,
  searchPlaces: autocompleteSearch,
  olaSearchPlaces: autocompleteSearch,
  olaReverseGeocode: reverseGeocode,
  haversineKm,
};
