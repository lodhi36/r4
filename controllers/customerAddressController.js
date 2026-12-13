const User = require('../models/User');
const LocationAuditLog = require('../models/LocationAuditLog');

// @desc    Get all saved delivery addresses for authenticated customer
// @route   GET /api/customer/addresses
// @access  Private (Customer)
exports.getSavedAddresses = async (req, res) => {
  try {
    const userId = req.user ? (req.user._id || req.user.id) : null;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const user = await User.findById(userId).select('savedDeliveryAddresses name phoneNumber').lean();
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const addresses = Array.isArray(user.savedDeliveryAddresses) ? user.savedDeliveryAddresses : [];
    // Sort so that default address is first
    addresses.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));

    return res.json({
      success: true,
      addresses,
    });
  } catch (error) {
    console.error('[GET SAVED ADDRESSES ERROR]:', error);
    return res.status(500).json({ success: false, message: 'Server error retrieving addresses' });
  }
};

// @desc    Add a new confirmed delivery address
// @route   POST /api/customer/addresses
// @access  Private (Customer)
exports.addSavedAddress = async (req, res) => {
  try {
    const userId = req.user ? (req.user._id || req.user.id) : null;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const {
      tag,
      label,
      houseNumber,
      floor,
      landmark,
      address,
      formattedAddress,
      latitude,
      longitude,
      locationAccuracy,
      isDefault,
    } = req.body;

    const lat = Number(latitude);
    const lon = Number(longitude);
    const accuracy = Number(locationAccuracy) || null;

    if (!lat || !lon || isNaN(lat) || isNaN(lon) || (lat === 0 && lon === 0)) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_COORDINATES',
        message: 'वैध GPS लोकेशन अक्षांश और देशांतर अनिवार्य हैं।',
      });
    }

    // REQUIREMENT 2: Accuracy warning (> 50m)
    let accuracyWarning = null;
    if (accuracy !== null && accuracy > 50) {
      accuracyWarning = 'लोकेशन ठीक नहीं मिल रही, कृपया पिन खुद ठीक करें।';
    }

    const fullAddr = formattedAddress || address || [houseNumber, floor, landmark].filter(Boolean).join(', ') || 'Saved Delivery Address';
    const resolvedTag = ['Home', 'Office', 'Other'].includes(tag) ? tag : (label || 'Home');

    if (!Array.isArray(user.savedDeliveryAddresses)) {
      user.savedDeliveryAddresses = [];
    }
    // Safety: strip legacy corrupt elements that lack coordinates
    user.savedDeliveryAddresses = user.savedDeliveryAddresses.filter(a => a && a.latitude && a.longitude);

    const shouldBeDefault = Boolean(isDefault || user.savedDeliveryAddresses.length === 0);
    if (shouldBeDefault) {
      user.savedDeliveryAddresses.forEach(a => { a.isDefault = false; });
    }

    const newAddressObj = {
      tag: resolvedTag,
      label: resolvedTag,
      houseNumber: String(houseNumber || '').trim(),
      floor: String(floor || '').trim(),
      landmark: String(landmark || '').trim(),
      address: fullAddr,
      formattedAddress: fullAddr,
      latitude: lat,
      longitude: lon,
      location: {
        type: 'Point',
        coordinates: [lon, lat],
      },
      locationAccuracy: accuracy,
      isDefault: shouldBeDefault,
      confirmedAt: new Date(),
    };

    user.savedDeliveryAddresses.push(newAddressObj);
    user.markModified('savedDeliveryAddresses');
    await user.save();

    const createdAddress = user.savedDeliveryAddresses[user.savedDeliveryAddresses.length - 1];

    // Audit Log Entry
    await LocationAuditLog.create({
      entityType: 'CUSTOMER_DROP',
      entityId: createdAddress._id,
      entityName: `${resolvedTag} - ${user.name || 'Customer'}`,
      changedBy: userId,
      changedByName: user.name || 'Customer',
      changedByRole: 'customer',
      oldLocation: null,
      newLocation: {
        latitude: lat,
        longitude: lon,
        address: fullAddr,
        coordinates: [lon, lat],
        tag: resolvedTag,
        houseNumber,
        floor,
        landmark,
      },
      accuracy,
      reason: 'Customer confirmed and saved new delivery address',
      ipAddress: req.ip || req.headers['x-forwarded-for'] || '',
      userAgent: req.headers['user-agent'] || '',
    });

    console.log(`🏠 [CUSTOMER ADDRESS SAVED] User ${userId} saved ${resolvedTag} address: Lat=${lat}, Lon=${lon}`);

    return res.status(201).json({
      success: true,
      message: 'Address saved successfully',
      accuracyWarning,
      address: createdAddress,
      addresses: user.savedDeliveryAddresses,
    });
  } catch (error) {
    console.error('[ADD SAVED ADDRESS ERROR]:', error);
    return res.status(500).json({ success: false, message: 'Server error saving address' });
  }
};

// @desc    Update a saved delivery address
// @route   PUT /api/customer/addresses/:id
// @access  Private (Customer)
exports.updateSavedAddress = async (req, res) => {
  try {
    const userId = req.user ? (req.user._id || req.user.id) : null;
    const { id } = req.params;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const user = await User.findById(userId);
    if (!user || !Array.isArray(user.savedDeliveryAddresses)) {
      return res.status(404).json({ success: false, message: 'User or address not found' });
    }

    const addr = user.savedDeliveryAddresses.id(id);
    if (!addr) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    const oldLoc = {
      latitude: addr.latitude,
      longitude: addr.longitude,
      address: addr.address,
      tag: addr.tag,
    };

    const {
      tag,
      label,
      houseNumber,
      floor,
      landmark,
      address,
      formattedAddress,
      latitude,
      longitude,
      locationAccuracy,
      isDefault,
    } = req.body;

    if (tag && ['Home', 'Office', 'Other'].includes(tag)) addr.tag = tag;
    if (label) addr.label = label;
    if (houseNumber !== undefined) addr.houseNumber = String(houseNumber).trim();
    if (floor !== undefined) addr.floor = String(floor).trim();
    if (landmark !== undefined) addr.landmark = String(landmark).trim();

    const fullAddr = formattedAddress || address;
    if (fullAddr) {
      addr.address = fullAddr;
      addr.formattedAddress = fullAddr;
    }

    if (latitude && longitude) {
      const lat = Number(latitude);
      const lon = Number(longitude);
      if (!isNaN(lat) && !isNaN(lon) && lat !== 0 && lon !== 0) {
        addr.latitude = lat;
        addr.longitude = lon;
        addr.location = { type: 'Point', coordinates: [lon, lat] };
      }
    }

    if (locationAccuracy !== undefined) addr.locationAccuracy = Number(locationAccuracy);

    if (isDefault) {
      user.savedDeliveryAddresses.forEach(a => { a.isDefault = false; });
      addr.isDefault = true;
    }

    user.markModified('savedDeliveryAddresses');
    await user.save();

    // Audit log
    await LocationAuditLog.create({
      entityType: 'CUSTOMER_DROP',
      entityId: addr._id,
      entityName: `${addr.tag} - ${user.name || 'Customer'}`,
      changedBy: userId,
      changedByName: user.name || 'Customer',
      changedByRole: 'customer',
      oldLocation: oldLoc,
      newLocation: {
        latitude: addr.latitude,
        longitude: addr.longitude,
        address: addr.address,
        coordinates: [addr.longitude, addr.latitude],
        tag: addr.tag,
      },
      accuracy: addr.locationAccuracy,
      reason: 'Customer updated saved delivery address',
      ipAddress: req.ip || req.headers['x-forwarded-for'] || '',
      userAgent: req.headers['user-agent'] || '',
    });

    return res.json({
      success: true,
      message: 'Address updated successfully',
      address: addr,
      addresses: user.savedDeliveryAddresses,
    });
  } catch (error) {
    console.error('[UPDATE SAVED ADDRESS ERROR]:', error);
    return res.status(500).json({ success: false, message: 'Server error updating address' });
  }
};

// @desc    Delete a saved delivery address
// @route   DELETE /api/customer/addresses/:id
// @access  Private (Customer)
exports.deleteSavedAddress = async (req, res) => {
  try {
    const userId = req.user ? (req.user._id || req.user.id) : null;
    const { id } = req.params;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const user = await User.findById(userId);
    if (!user || !Array.isArray(user.savedDeliveryAddresses)) {
      return res.status(404).json({ success: false, message: 'User or address not found' });
    }

    const initialLen = user.savedDeliveryAddresses.length;
    user.savedDeliveryAddresses = user.savedDeliveryAddresses.filter(a => a._id.toString() !== id);

    if (user.savedDeliveryAddresses.length === initialLen) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    // If default was deleted, make first one default
    if (user.savedDeliveryAddresses.length > 0 && !user.savedDeliveryAddresses.some(a => a.isDefault)) {
      user.savedDeliveryAddresses[0].isDefault = true;
    }

    user.markModified('savedDeliveryAddresses');
    await user.save();

    return res.json({
      success: true,
      message: 'Address deleted successfully',
      addresses: user.savedDeliveryAddresses,
    });
  } catch (error) {
    console.error('[DELETE SAVED ADDRESS ERROR]:', error);
    return res.status(500).json({ success: false, message: 'Server error deleting address' });
  }
};

// @desc    Set address as default
// @route   PATCH /api/customer/addresses/:id/default
// @access  Private (Customer)
exports.setDefaultAddress = async (req, res) => {
  try {
    const userId = req.user ? (req.user._id || req.user.id) : null;
    const { id } = req.params;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const user = await User.findById(userId);
    if (!user || !Array.isArray(user.savedDeliveryAddresses)) {
      return res.status(404).json({ success: false, message: 'User or address not found' });
    }

    let found = false;
    user.savedDeliveryAddresses.forEach(a => {
      if (a._id.toString() === id) {
        a.isDefault = true;
        found = true;
      } else {
        a.isDefault = false;
      }
    });

    if (!found) {
      return res.status(404).json({ success: false, message: 'Address not found' });
    }

    user.markModified('savedDeliveryAddresses');
    await user.save();

    return res.json({
      success: true,
      message: 'Default address updated',
      addresses: user.savedDeliveryAddresses,
    });
  } catch (error) {
    console.error('[SET DEFAULT ADDRESS ERROR]:', error);
    return res.status(500).json({ success: false, message: 'Server error updating default address' });
  }
};
