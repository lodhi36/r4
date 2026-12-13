const User = require('../models/User');
const LocationAuditLog = require('../models/LocationAuditLog');
const path = require('path');
const fs = require('fs');
const { fetchRealRoadDistance } = require('../services/roadDistanceService');
const { emitStoreVisibilityEvent } = require('../utils/storeVisibilityHelper');

let ioInstance = null;
const setIO = (io) => { ioInstance = io; };
const { sendNotification } = require('../services/notificationService');

// In-Memory Cache for lightning-fast restaurant listing (< 1ms responses)
let cachedRestaurantsData = null;
let lastRestaurantsCacheTime = 0;
const RESTAURANTS_CACHE_TTL = 10 * 60 * 1000; // 10 minutes ultra-fast in-memory cache

const invalidateRestaurantsCache = () => {
  cachedRestaurantsData = null;
  lastRestaurantsCacheTime = 0;
  console.log('🔄 [RESTAURANTS CACHE INVALIDATED] Next request will fetch fresh MongoDB data');
};

// @desc    Setup or Update Profile
// @route   POST /api/profile/setup
// @access  Private
const setupProfile = async (req, res, next) => {
  try {
    const { name, age, gender, lookingFor, bio, hobbies, location } = req.body;

    console.log(`\n========== [PROFILE SETUP API] ==========`);
    console.log(`[PROFILE] User ID: ${req.user.id}`);
    console.log(`[PROFILE] Data received:`, { name, age, gender, lookingFor, bio, location });

    const user = await User.findById(req.user.id);

    if (!user) {
      console.log(`[PROFILE] ERROR: User ${req.user.id} NOT FOUND in MongoDB`);
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const { normalizeRole } = require('../utils/identityHelper');
    const supplierLocationFields = [
      'location', 'address', 'fullAddress', 'businessAddress', 'businessLocation',
      'latitude', 'longitude', 'businessLatitude', 'businessLongitude',
      'coordinates', 'coords', 'locationCoords', 'storeLocation', 'liveLocation', 'currentDeviceLocation',
      'permanentStoreLocation', 'pendingStoreLocationUpdate',
    ];
    if (
      normalizeRole(user.role) === 'supplier' &&
      supplierLocationFields.some((field) => req.body[field] !== undefined)
    ) {
      return res.status(403).json({
        success: false,
        code: 'LOCATION_LOCKED',
        message: 'Supplier location is locked after registration. Use the dedicated Admin location endpoint to change it.',
      });
    }

    // Process files if uploaded
    if (req.files) {
      if (req.files.profilePicture && req.files.profilePicture[0]) {
        user.profilePicture = `/uploads/${req.files.profilePicture[0].filename}`;
        user.isCustomPhoto = true;
        console.log(`[PROFILE] Profile picture uploaded: ${user.profilePicture}`);
      }
    }

    // Parse hobbies if sent as stringified array
    let parsedHobbies = hobbies;
    if (typeof hobbies === 'string') {
      try {
        parsedHobbies = JSON.parse(hobbies);
      } catch (e) {
        parsedHobbies = hobbies.split(',').map(h => h.trim());
      }
    }

    if (name && name !== user.name) {
      user.name = name;
      user.isCustomName = true;
    }
    user.age = age ? parseInt(age) : user.age;
    user.gender = gender || user.gender;
    user.lookingFor = lookingFor || user.lookingFor;
    user.bio = bio || user.bio;
    user.hobbies = parsedHobbies || user.hobbies;
    user.location = location || user.location;
    user.isProfileComplete = true;

    await user.save();

    console.log(`[PROFILE] SUCCESS: Profile saved to MongoDB`);
    console.log(`[PROFILE]   name: ${user.name}`);
    console.log(`[PROFILE]   age: ${user.age}`);
    console.log(`[PROFILE]   gender: ${user.gender}`);
    console.log(`[PROFILE]   isProfileComplete: ${user.isProfileComplete}`);
    console.log(`[PROFILE]   profilePicture: ${user.profilePicture || 'NONE'}`);
    console.log(`[PROFILE]   location: ${user.location}`);

    // Emit real-time event to all connected clients that a new profile is active
    const activeIo = ioInstance || global.io;
    if (activeIo) {
      activeIo.emit('new_profile_active', user);
      if (user.role === 'supplier' || user.role === 'restaurant' || user.role === 'seller_partner') {
        const payload = {
          restaurantId: String(user._id),
          supplierId: String(user._id),
          name: user.name || user.restaurantName,
          restaurantName: user.restaurantName || user.name,
          categoryName: user.categoryName,
          location: user.location || user.address,
          user,
        };
        activeIo.emit('RESTAURANT_UPDATED', payload);
        activeIo.emit('NEW_SUPPLIER', payload);
      }
      console.log(`[PROFILE] Socket event 'new_profile_active' emitted`);
    }

    console.log(`========== [PROFILE SETUP END] ==========\n`);

    res.json({
      success: true,
      message: 'Profile updated successfully',
      user
    });
  } catch (error) {
    console.error(`[PROFILE] CRITICAL ERROR:`, error.message, error);
    next(error);
  }
};

const mongoose = require('mongoose');

// @desc    Get profile details of a specific user
// @route   GET /api/profile/:id
// @access  Private
const getProfileById = async (req, res, next) => {
  try {
    const id = req.params.id;
    let profileUser = null;
    const targetRole = (req.query.role || req.headers['x-role'] || (req.user && req.user.role))
      ? String(req.query.role || req.headers['x-role'] || req.user.role).toLowerCase()
      : null;

    if (mongoose.Types.ObjectId.isValid(id)) {
      profileUser = await User.findById(id).select('-password -verifiedFaceImage');
    }
    if (!profileUser) {
      const query = {
        $or: [
          ...(!targetRole || ['supplier', 'seller_partner'].includes(targetRole) ? [{ partnerId: id }, { supplierId: id }] : []),
          { phoneNumber: id },
          { phone: id },
          { username: id },
          { email: id },
        ]
      };
      if (targetRole) {
        query.role = targetRole;
      }
      profileUser = await User.findOne(query).select('-password -verifiedFaceImage');
    }

    if (!profileUser) {
      return res.status(404).json({
        success: false,
        message: 'Profile not found'
      });
    }

    const isSupplier = Boolean(
      profileUser.role === 'supplier' ||
      profileUser.role === 'restaurant' ||
      profileUser.role === 'seller_partner' ||
      ['supplier', 'seller_partner', 'restaurant'].includes(String(profileUser.role || '').toLowerCase())
    );

    if (isSupplier) {
      const isOnlineVal = (profileUser.restaurant_status !== undefined && profileUser.restaurant_status !== null)
        ? profileUser.restaurant_status === 'online'
        : Boolean(profileUser.isOnline === true || profileUser.status === 'online');
      const { sanitizeUserForRole } = require('../utils/identityHelper');
      const profileObj = sanitizeUserForRole(profileUser);
      profileObj.locationLocked = true;
      profileObj.isOnline = isOnlineVal;
      profileObj.restaurant_status = isOnlineVal ? 'online' : 'offline';
      return res.json({ success: true, profile: profileObj });
    }

    const isOwnerOrAdmin = Boolean(
      req.user &&
      (req.user.isAdmin || req.user.role === 'admin' || String(req.user._id || req.user.id) === String(profileUser._id))
    );
    const { sanitizeUserForRole } = require('../utils/identityHelper');
    const safeProfile = sanitizeUserForRole(profileUser);
    if (!isOwnerOrAdmin) {
      delete safeProfile.aadhaarNumber;
      delete safeProfile.panNumber;
      delete safeProfile.panCard;
      delete safeProfile.upiId;
      delete safeProfile.refreshToken;
      delete safeProfile.faceSignature;
      delete safeProfile.faceEmbedding;
      delete safeProfile.faceDescriptor;
      delete safeProfile.aadhaarDocument;
      delete safeProfile.panDocument;
      delete safeProfile.drivingLicense;
    }
    res.json({ success: true, profile: safeProfile });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Error fetching profile'
    });
  }
};

// @desc    Authoritative Restaurant Availability Check
// @route   GET /api/profile/restaurant-availability/:id
// @access  Public / Private
const checkRestaurantAvailability = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ success: false, message: 'Restaurant ID required' });
    }

    let user = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      user = await User.findById(id).lean();
    }
    if (!user) {
      user = await User.findOne({
        $or: [{ phoneNumber: id }, { phone: id }, { username: id }, { email: id }]
      }).lean();
    }

    if (!user) {
      return res.json({
        success: true,
        restaurantId: id,
        isOnline: false,
        isAvailable: false,
        restaurant_status: 'offline',
        message: 'Restaurant partner not registered'
      });
    }

    const socketIO = ioInstance || req.app.get('io');
    const uIdStr = String(user._id);
    const hasActiveSocketRoom = Boolean(socketIO && socketIO.sockets && socketIO.sockets.adapter && socketIO.sockets.adapter.rooms.has(`user_${uIdStr}`));

    // Authoritative status: ONLY online if restaurant explicitly toggled/saved online in DB!
    const isDbOnline = (user.restaurant_status !== undefined && user.restaurant_status !== null)
      ? user.restaurant_status === 'online'
      : Boolean(user.isOnline === true);

    const canonLat = Number(user.businessLatitude || user.latitude || (user.locationCoords && user.locationCoords.latitude) || 0);
    const canonLon = Number(user.businessLongitude || user.longitude || (user.locationCoords && user.locationCoords.longitude) || 0);
    const canonAddr = (user.businessAddress || user.fullAddress || user.location || user.address || '').trim();

    return res.json({
      success: true,
      restaurantId: uIdStr,
      name: user.name || user.restaurantName || user.username || 'Restaurant Partner',
      restaurantName: user.restaurantName || user.name || 'Restaurant Partner',
      phone: user.phoneNumber || user.phone || '',
      latitude: canonLat,
      longitude: canonLon,
      businessLatitude: canonLat,
      businessLongitude: canonLon,
      businessAddress: canonAddr,
      location: canonAddr,
      address: canonAddr,
      fullAddress: canonAddr,
      isOnline: isDbOnline,
      isAvailable: isDbOnline && user.isAvailable !== false,
      restaurant_status: isDbOnline ? 'online' : 'offline',
      hasSocketConnected: hasActiveSocketRoom,
      categoryName: user.categoryName || user.businessCategoryName || user.partnerType || user.businessType || '',
      businessCategoryName: user.businessCategoryName || user.categoryName || '',
      partnerType: user.partnerType || '',
      businessType: user.businessType || user.business_type || '',
    });
  } catch (err) {
    console.error('[CHECK AVAILABILITY ERROR]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

const updateProfile = async (req, res, next) => {
  try {
    const { normalizeRole, sanitizeUserForRole } = require('../utils/identityHelper');
    let user = null;

    const authId = req.user ? String(req.user._id || req.user.id || '') : '';
    const authRole = req.user ? normalizeRole(req.user.role) : '';

    if (!authId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required to update profile',
      });
    }

    // Strict ownership: Non-admin users can ONLY update their own authenticated account!
    let paramId = req.params.id;
    if (paramId === 'undefined' || paramId === 'null') paramId = null;

    if (authRole !== 'admin') {
      if (paramId && String(paramId) !== authId) {
        // Only allow if paramId is this supplier's own partnerId
        const selfDoc = await User.findById(authId);
        const ownsPartnerId = Boolean(
          selfDoc && selfDoc.partnerId && String(paramId) === String(selfDoc.partnerId)
        );
        if (!selfDoc || !ownsPartnerId) {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: You can only update your own profile.',
          });
        }
        user = selfDoc;
      } else {
        user = await User.findById(authId);
      }
    } else {
      if (paramId && mongoose.Types.ObjectId.isValid(paramId)) {
        user = await User.findById(paramId);
      }
      if (!user && paramId) {
        user = await User.findOne({ $or: [{ partnerId: paramId }, { supplierId: paramId }] });
      }
      const bodySupplierId = req.body.supplierId || req.body.partnerId || req.body.userId || req.body.restaurantId;
      if (!user && bodySupplierId && mongoose.Types.ObjectId.isValid(bodySupplierId)) {
        user = await User.findById(bodySupplierId);
      }
      if (!user) {
        user = await User.findById(authId);
      }
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User profile not found for update'
      });
    }

    const userNormRole = normalizeRole(user.role);
    const isSupplierAccount = userNormRole === 'supplier';

    const { bio, hobbies, profilePicture, name, age, gender, lookingFor, location, address, email, phone, phoneNumber, upiId, bankDetails, isOnline, isAvailable, latitude, longitude, locationCoords } = req.body;
    const supplierLocationFields = [
      'location', 'address', 'fullAddress', 'businessAddress', 'businessLocation',
      'latitude', 'longitude', 'businessLatitude', 'businessLongitude', 'lat', 'lon', 'lng',
      'coordinates', 'locationCoords', 'coords', 'storeLocation', 'liveLocation', 'currentDeviceLocation',
      'permanentStoreLocation', 'pendingStoreLocationUpdate',
    ];
    if (
      isSupplierAccount &&
      supplierLocationFields.some((field) => req.body[field] !== undefined)
    ) {
      return res.status(403).json({
        success: false,
        code: 'LOCATION_LOCKED',
        locationLocked: true,
        message: 'Supplier location is locked after registration. Use the dedicated Admin location endpoint to change it.',
      });
    }

    if (isOnline !== undefined) user.isOnline = Boolean(isOnline);
    if (isAvailable !== undefined) user.isAvailable = Boolean(isAvailable);
    if (bio !== undefined) user.bio = bio;
    if (hobbies !== undefined) user.hobbies = hobbies;
    if (profilePicture !== undefined) {
      const cleanPhoto = typeof profilePicture === 'string' ? profilePicture.trim() : '';
      const oldPhotoPath = user.profilePicture || user.coverImage || user.image;
      user.profilePicture = cleanPhoto;
      user.isCustomPhoto = Boolean(cleanPhoto);
      user.image = cleanPhoto;
      user.coverImage = cleanPhoto;
      if (cleanPhoto) {
        user.photos = [cleanPhoto];
        if (isSupplierAccount) {
          user.supplierPhotos = [cleanPhoto];
        }
      } else {
        user.photos = [];
        if (isSupplierAccount) {
          user.supplierPhotos = [];
        }
        user.image = '';
        user.coverImage = '';

        // Safe local storage cleanup
        if (oldPhotoPath && typeof oldPhotoPath === 'string' && oldPhotoPath.startsWith('/uploads/') && !oldPhotoPath.includes('..')) {
          try {
            const filePath = path.join(__dirname, '..', oldPhotoPath);
            if (fs.existsSync(filePath)) {
              fs.unlinkSync(filePath);
              console.log(`[PHOTO DELETE] Unlinked file from storage: ${filePath}`);
            }
          } catch (unlinkErr) {
            console.warn('[PHOTO UNLINK NOTICE]', unlinkErr.message);
          }
        }
      }
    }
    if (req.body.image !== undefined) {
      user.image = typeof req.body.image === 'string' ? req.body.image.trim() : '';
    }
    if (name !== undefined && typeof name === 'string' && name.trim()) {
      user.name = name.trim();
      if (isSupplierAccount) {
        user.restaurantName = name.trim();
      }
      user.isCustomName = true;
    }
    if (isSupplierAccount && req.body.restaurantName !== undefined && typeof req.body.restaurantName === 'string' && req.body.restaurantName.trim()) {
      user.restaurantName = req.body.restaurantName.trim();
      user.name = req.body.restaurantName.trim();
      user.isCustomName = true;
    }
    if (age !== undefined) user.age = age ? parseInt(age) : user.age;
    if (gender !== undefined) user.gender = gender;
    if (lookingFor !== undefined) user.lookingFor = lookingFor;
    
    // Permanent Location & Coordinates Update (Safely parse string vs object to prevent '[object Object]')
    let rawAddr = req.body.fullAddress || req.body.address || req.body.location || location || address || '';
    if (typeof rawAddr === 'object' && rawAddr !== null) {
      rawAddr = rawAddr.fullAddress || rawAddr.address || rawAddr.location || rawAddr.landmark || rawAddr.area || '';
    }
    let resolvedAddressStr = String(rawAddr || '').trim();
    if (resolvedAddressStr === '[object Object]') {
      resolvedAddressStr = '';
    }

    if (resolvedAddressStr) {
      user.location = resolvedAddressStr;
      user.address = resolvedAddressStr;
      user.fullAddress = resolvedAddressStr;
    }

    const resolvedLat = Number(req.body.businessLatitude || latitude || req.body.lat || (locationCoords && locationCoords.latitude) || (req.body.coords && req.body.coords.latitude) || (typeof req.body.location === 'object' && req.body.location?.latitude) || 0);
    const resolvedLon = Number(req.body.businessLongitude || longitude || req.body.lon || req.body.lng || (locationCoords && locationCoords.longitude) || (req.body.coords && req.body.coords.longitude) || (typeof req.body.location === 'object' && req.body.location?.longitude) || 0);
    if (!isNaN(resolvedLat) && resolvedLat !== 0) {
      user.latitude = resolvedLat;
      user.businessLatitude = resolvedLat;
    }
    if (!isNaN(resolvedLon) && resolvedLon !== 0) {
      user.longitude = resolvedLon;
      user.businessLongitude = resolvedLon;
    }
    if (resolvedAddressStr) {
      user.businessAddress = resolvedAddressStr;
      user.businessLocation = resolvedAddressStr;
      user.location = resolvedAddressStr;
      user.address = resolvedAddressStr;
      user.fullAddress = resolvedAddressStr;
    }
    if (user.latitude && user.longitude) {
      user.locationCoords = { latitude: user.latitude, longitude: user.longitude };
      user.liveLocation = {
        type: 'Point',
        coordinates: [user.longitude, user.latitude],
      };
    }
    if (req.body.currentDeviceLocation !== undefined) {
      user.currentDeviceLocation = req.body.currentDeviceLocation;
    } else if (user.latitude && user.longitude) {
      user.currentDeviceLocation = {
        latitude: user.latitude,
        longitude: user.longitude,
        address: user.location || user.address || '',
        timestamp: new Date(),
      };
    }
    if (req.body.businessLocation !== undefined) {
      user.businessLocation = req.body.businessLocation;
    } else if (!user.businessLocation && user.location) {
      user.businessLocation = user.location;
    }
    if (email !== undefined && email.trim() && !user.firebaseUid) {
      user.email = email.trim().toLowerCase();
    }
    if (upiId !== undefined) user.upiId = upiId;
    if (req.body.businessType !== undefined) {
      user.businessType = String(req.body.businessType).trim().toLowerCase();
      user.business_type = user.businessType;
    }
    if (req.body.business_type !== undefined) {
      user.business_type = String(req.body.business_type).trim().toLowerCase();
      user.businessType = user.business_type;
    }
    if (req.body.partnerType !== undefined) {
      user.partnerType = String(req.body.partnerType).trim().toUpperCase();
    }
    if (req.body.categoryName !== undefined || req.body.businessCategoryName !== undefined) {
      const catVal = String(req.body.categoryName || req.body.businessCategoryName).trim();
      user.categoryName = catVal;
      user.businessCategoryName = catVal;
    }
    if (req.body.category !== undefined) {
      user.category = req.body.category;
    }
    if (req.body.businessCategoryId !== undefined) {
      user.businessCategoryId = req.body.businessCategoryId;
    }
    if (req.body.supplierPhotos !== undefined) {
      let photosArr = [];
      if (typeof req.body.supplierPhotos === 'string') {
        try {
          photosArr = JSON.parse(req.body.supplierPhotos);
        } catch (e) {
          photosArr = req.body.supplierPhotos ? req.body.supplierPhotos.split(',').map((s) => s.trim()) : [];
        }
      } else if (Array.isArray(req.body.supplierPhotos)) {
        photosArr = req.body.supplierPhotos;
      }
      user.supplierPhotos = photosArr.filter((p) => p && typeof p === 'string' && !p.startsWith('data:image')).slice(0, 5);
      if (!user.coverImage && user.supplierPhotos.length > 0) {
        user.coverImage = user.supplierPhotos[0];
      }
    }
    if (req.body.photos !== undefined) {
      if (Array.isArray(req.body.photos)) {
        user.photos = req.body.photos.filter((p) => p && typeof p === 'string' && !p.startsWith('data:image')).slice(0, 6);
      } else if (typeof req.body.photos === 'string' && req.body.photos.trim() === '') {
        user.photos = [];
      }
    }
    if (req.body.coverImage !== undefined && typeof req.body.coverImage === 'string') {
      user.coverImage = req.body.coverImage.trim();
    }

    user.markModified('photos');
    user.markModified('supplierPhotos');
    try {
      await user.save();
    } catch (saveErr) {
      if (saveErr.name === 'VersionError') {
        console.warn(`[Profile VersionError gracefully handled - persisting via atomic update for ${user._id}]`);
        const updateObj = user.toObject();
        delete updateObj.__v;
        await User.findByIdAndUpdate(user._id, { $set: updateObj });
      } else {
        throw saveErr;
      }
    }

    // Atomic direct MongoDB native update for photo state (role-scoped)
    const nativePhotoUpdate = {
      profilePicture: user.profilePicture || '',
      image: user.image || '',
      photos: user.photos || [],
    };
    if (isSupplierAccount) {
      nativePhotoUpdate.coverImage = user.coverImage || '';
      nativePhotoUpdate.supplierPhotos = user.supplierPhotos || [];
    }
    await mongoose.connection.db.collection('users').updateOne(
      { _id: user._id },
      { $set: nativePhotoUpdate }
    );

    if (isSupplierAccount) {
      invalidateRestaurantsCache();
    }

    const sanitizedUser = sanitizeUserForRole(user);
    console.log(`[PROFILE UPDATE] User ${user._id} (${userNormRole}) updated: Name='${user.name}', Lat=${user.latitude}, Lon=${user.longitude}, Loc='${user.location}'`);

    const socketIO = ioInstance || req.app.get('io');
    if (socketIO) {
      if (isSupplierAccount) {
        console.log(`📢 [REAL-TIME RESTAURANT UPDATE] Emitting supplier profile update for ${user._id}: name='${user.name}'`);
        const payload = {
          restaurantId: String(user._id),
          supplierId: String(user._id),
          id: String(user._id),
          userId: String(user._id),
          role: 'supplier',
          name: user.restaurantName || user.name,
          restaurantName: user.restaurantName || user.name,
          latitude: user.latitude,
          longitude: user.longitude,
          location: user.location,
          address: user.address || user.location,
          categoryName: user.categoryName,
          profilePicture: user.profilePicture || '',
          coverImage: user.coverImage || '',
          image: user.image || '',
          photos: user.photos || [],
          supplierPhotos: user.supplierPhotos || [],
          user: sanitizedUser,
        };
        socketIO.emit('restaurant_name_updated', payload);
        socketIO.emit('RESTAURANT_NAME_UPDATED', payload);
        socketIO.emit('RESTAURANT_UPDATED', payload);
        socketIO.emit('RESTAURANT_LOCATION_UPDATED', payload);
        socketIO.emit('update_restaurant_name', payload);
        emitStoreVisibilityEvent(socketIO, user, (resolvedLat && resolvedLon) ? 'location' : 'visibility');
        socketIO.emit('RESTAURANT_IMAGE_UPDATED', {
          restaurantId: String(user._id),
          supplierId: String(user._id),
          profilePicture: user.profilePicture || '',
          coverImage: user.coverImage || '',
          image: user.image || '',
          photos: user.photos || [],
          supplierPhotos: user.supplierPhotos || [],
        });
        socketIO.emit('user_status_change', {
          userId: String(user._id),
          role: 'supplier',
          name: user.restaurantName || user.name,
          isOnline: user.isOnline,
          restaurant_status: user.restaurant_status,
        });
      } else {
        // Strictly private room emission for Customer / Rider — NEVER pollute supplier/customer store events!
        socketIO.to(`user_${String(user._id)}`).emit('profile_updated', {
          userId: String(user._id),
          role: userNormRole,
          user: sanitizedUser,
        });
      }
    }

    res.json({
      success: true,
      message: 'Profile updated successfully',
      profile: sanitizedUser,
      user: sanitizedUser
    });
  } catch (error) {
    console.error('❌ [UPDATE PROFILE CAUGHT ERROR]:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

const uploadPhoto = async (req, res, next) => {
  try {
    if (!req.files || !req.files.photo || !req.files.photo[0]) {
      return res.status(400).json({ success: false, message: 'Please upload an image' });
    }

    const photoUrl = `/uploads/${req.files.photo[0].filename}`;

    // Immediately persist in MongoDB ONLY for authenticated caller
    const targetUserId = req.user?.id || req.user?._id;
    if (targetUserId && mongoose.Types.ObjectId.isValid(targetUserId)) {
      try {
        const u = await User.findById(targetUserId);
        if (u) {
          const isSupp = ['supplier', 'seller_partner', 'restaurant'].includes(String(u.role || '').toLowerCase());
          u.profilePicture = photoUrl;
          u.image = photoUrl;
          u.photos = [photoUrl];
          u.isCustomPhoto = true;
          if (isSupp) {
            u.coverImage = photoUrl;
            u.supplierPhotos = [photoUrl];
          }
          await u.save();
          if (isSupp) invalidateRestaurantsCache();
          console.log(`[UPLOAD PHOTO] Persisted photoUrl '${photoUrl}' immediately to ${u.role} ${targetUserId}`);
        }
      } catch (dbErr) {
        console.error('[UPLOAD PHOTO DB PERSIST ERROR]', dbErr);
      }
    }

    res.json({
      success: true,
      message: 'Image uploaded successfully',
      photoUrl
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Upload up to 5 store/restaurant photos
// @route   POST /api/profile/upload-store-photos
// @access  Private / Optional
const uploadStorePhotos = async (req, res, next) => {
  try {
    const rawFiles = req.files;
    let files = [];
    if (Array.isArray(rawFiles)) {
      files = rawFiles;
    } else if (rawFiles && rawFiles.photos && Array.isArray(rawFiles.photos)) {
      files = rawFiles.photos;
    } else if (req.file) {
      files = [req.file];
    }

    if (!files || files.length === 0) {
      return res.status(400).json({ success: false, message: 'Please upload at least one image' });
    }

    const uploadedUrls = files.map((f) => `/uploads/${f.filename}`);

    const { normalizeRole } = require('../utils/identityHelper');
    const authId = req.user ? String(req.user._id || req.user.id || '') : '';
    const authRole = req.user ? normalizeRole(req.user.role) : '';
    let targetUserId = authId;
    if (authRole === 'admin') {
      targetUserId = req.body.userId || req.body.restaurantId || req.body.supplierId || authId;
    }
    if (!targetUserId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    const user = await User.findById(targetUserId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }
    if (normalizeRole(user.role) !== 'supplier' && authRole !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden: Store photos can only be uploaded by a Supplier account.' });
    }
    {
      if (user) {
        const existing = Array.isArray(user.supplierPhotos) ? user.supplierPhotos : [];
        const combined = [...existing, ...uploadedUrls].slice(0, 5);
        user.supplierPhotos = combined;
        if (!user.coverImage && combined.length > 0) {
          user.coverImage = combined[0];
        }
        await user.save();
        invalidateRestaurantsCache();

        const socketIO = ioInstance || req.app.get('io');
        if (socketIO) {
          socketIO.emit('RESTAURANT_IMAGES_UPDATED', {
            restaurantId: String(user._id),
            images: combined,
            supplierPhotos: combined,
            coverImage: user.coverImage,
          });
        }
        return res.json({
          success: true,
          message: 'Store photos uploaded and saved successfully',
          images: combined,
          supplierPhotos: combined,
          uploadedUrls,
        });
      }
    }

    return res.json({
      success: true,
      message: 'Store photos uploaded successfully',
      uploadedUrls,
    });
  } catch (error) {
    console.error('[UPLOAD STORE PHOTOS ERROR]', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update Restaurant Online/Offline Status
// @route   PUT /api/profile/status
// @access  Private (Authenticated User/Restaurant)
const updateStatus = async (req, res, next) => {
  try {
    let targetUserId = (req.user && req.user.role !== 'admin')
      ? (req.user.id || req.user._id)
      : ((req.user && (req.user.id || req.user._id)) || req.body.userId || req.params.id);
    let existingUser = null;
    if (targetUserId && mongoose.Types.ObjectId.isValid(targetUserId)) {
      existingUser = await User.findById(targetUserId).select('role name username address latitude longitude approvalStatus isActive isSuspended');
    }
    if (!existingUser && targetUserId) {
      existingUser = await User.findOne({
        $or: [
          { partnerId: targetUserId },
          { supplierId: targetUserId },
          { phoneNumber: targetUserId }
        ]
      }).select('role name username address latitude longitude approvalStatus isActive isSuspended');
    }
    if (!existingUser && req.user && (req.user.id || req.user._id)) {
      existingUser = await User.findById(req.user.id || req.user._id).select('role name username address latitude longitude approvalStatus isActive isSuspended');
    }
    if (!existingUser) {
      return res.status(200).json({ success: true, isOnline: req.body.status === 'online' || req.body.isOnline === true, message: 'Status recorded' });
    }
    const userId = existingUser._id;

    const { status, isOnline } = req.body;
    let targetStatus = 'offline';
    if (status === 'online' || isOnline === true || isOnline === 'true') {
      targetStatus = 'online';
    } else if (status === 'offline' || isOnline === false || isOnline === 'false') {
      targetStatus = 'offline';
    }
    const isOnlineVal = targetStatus === 'online';

    const userRole = (existingUser.role || req.body.role || '').toLowerCase();
    const isRider = ['delivery_partner', 'rider', 'provider', 'driver'].includes(userRole);
    const isSupplier = ['supplier', 'seller_partner', 'restaurant', 'store', 'merchant'].includes(userRole);
    const isCustomer = !isRider && !isSupplier;
    const supplierLocationFields = [
      'location', 'address', 'fullAddress', 'businessAddress', 'businessLocation',
      'latitude', 'longitude', 'businessLatitude', 'businessLongitude', 'lat', 'lon', 'lng',
      'coordinates', 'locationCoords', 'coords', 'storeLocation', 'liveLocation', 'currentDeviceLocation',
      'permanentStoreLocation', 'pendingStoreLocationUpdate',
    ];
    if (
      isSupplier &&
      supplierLocationFields.some((field) => req.body[field] !== undefined)
    ) {
      return res.status(403).json({
        success: false,
        code: 'LOCATION_LOCKED',
        locationLocked: true,
        message: 'Supplier location is locked after registration. Use the dedicated Admin location endpoint to change it.',
      });
    }

    if (isSupplier && isOnlineVal) {
      const appStat = String(existingUser.approvalStatus || '').toUpperCase();
      if (appStat && appStat !== 'APPROVED') {
        return res.status(403).json({
          success: false,
          message: 'Your store account must be APPROVED by Admin before going Online.',
        });
      }
      if (existingUser.isActive === false || existingUser.isSuspended === true) {
        return res.status(403).json({
          success: false,
          message: 'Your store account is currently inactive or suspended.',
        });
      }
    }

    console.log(`[STATUS API] ${isRider ? 'Rider' : (isSupplier ? 'Supplier' : 'Customer')} ${userId} (${existingUser.name || 'User'}) requested status update to '${targetStatus}'`);

    const updateData = {
      isOnline: isOnlineVal,
      isAvailable: isOnlineVal,
      lastSeen: new Date()
    };

    if (isRider) {
      updateData.rider_status = targetStatus;
    } else if (isSupplier) {
      updateData.restaurant_status = targetStatus;
    }

    // Persist real-time coordinates and address if passed from hardware GPS
    const lat = Number(req.body.latitude || req.body.lat || req.body.businessLatitude || (req.body.locationCoords && req.body.locationCoords.latitude) || 0);
    const lon = Number(req.body.longitude || req.body.lon || req.body.businessLongitude || (req.body.locationCoords && req.body.locationCoords.longitude) || 0);
    let rawAddr = req.body.fullAddress || req.body.address || req.body.location || req.body.businessAddress || '';
    if (typeof rawAddr === 'object' && rawAddr !== null) {
      rawAddr = rawAddr.fullAddress || rawAddr.address || rawAddr.location || '';
    }
    const resolvedAddr = String(rawAddr || '').trim();

    if (!isNaN(lat) && lat !== 0 && !isNaN(lon) && lon !== 0) {
      updateData.latitude = lat;
      updateData.longitude = lon;
      updateData.businessLatitude = lat;
      updateData.businessLongitude = lon;
      updateData.locationCoords = { latitude: lat, longitude: lon };
      updateData.liveLocation = {
        type: 'Point',
        coordinates: [lon, lat]
      };
      updateData.currentDeviceLocation = {
        latitude: lat,
        longitude: lon,
        address: resolvedAddr || existingUser.address || '',
        timestamp: new Date()
      };
    }

    if (resolvedAddr && resolvedAddr !== '[object Object]') {
      updateData.address = resolvedAddr;
      updateData.fullAddress = resolvedAddr;
      updateData.location = resolvedAddr;
      updateData.businessAddress = resolvedAddr;
      updateData.businessLocation = resolvedAddr;
    }

    const user = await User.findByIdAndUpdate(
      userId,
      updateData,
      { new: true }
    ).select('-password');

    invalidateRestaurantsCache();

    // Sync in-memory onlineRiders map ONLY for actual riders
    try {
      const { onlineRiders } = require('../sockets/socketHandler');
      if (onlineRiders) {
        if (isRider && isOnlineVal) {
          const userLat = Number(user.latitude || user.locationCoords?.latitude || 0);
          const userLon = Number(user.longitude || user.locationCoords?.longitude || 0);
          onlineRiders.set(userId.toString(), {
            riderId: userId.toString(),
            name: user.name || user.username || 'Rider',
            location: { latitude: userLat, longitude: userLon },
            isOnline: true,
            isAvailable: true,
            role: userRole
          });
        } else {
          onlineRiders.delete(userId.toString());
        }
      }
    } catch (e) {}

    // Emit real-time event to connected sockets
    if (ioInstance) {
      ioInstance.emit('user_status_change', {
        userId,
        isOnline: isOnlineVal,
        isAvailable: isOnlineVal,
        restaurant_status: isSupplier ? targetStatus : 'offline',
        rider_status: isRider ? targetStatus : 'offline',
        role: isRider ? 'rider' : (isSupplier ? 'supplier' : 'customer')
      });

      if (isRider) {
        ioInstance.to('admin_tracking').emit('rider_status_admin', { riderId: userId, isOnline: isOnlineVal, isAvailable: isOnlineVal, role: userRole });
        const riderPayload = {
          riderId: String(userId),
          userId: String(userId),
          name: user.name || user.username || 'Rider',
          isOnline: isOnlineVal,
          isAvailable: isOnlineVal,
          latitude: user.latitude || user.businessLatitude || null,
          longitude: user.longitude || user.businessLongitude || null,
          status: targetStatus,
        };
        ioInstance.emit(isOnlineVal ? 'RIDER_ONLINE' : 'RIDER_OFFLINE', riderPayload);
        ioInstance.emit('rider_online_status', { riderId: String(userId), isOnline: isOnlineVal });
      } else if (isSupplier) {
        ioInstance.to('admin_tracking').emit('supplier_status_admin', { supplierId: userId, isOnline: isOnlineVal, restaurant_status: targetStatus, role: userRole });
        const storePayload = {
          restaurantId: String(userId),
          supplierId: String(userId),
          userId: String(userId),
          id: String(userId),
          isOnline: isOnlineVal,
          isAvailable: isOnlineVal,
          restaurant_status: targetStatus,
          name: user.restaurantName || user.name || 'Store',
          categoryName: user.categoryName || user.businessCategoryName || 'General',
          businessCategoryName: user.businessCategoryName || user.categoryName || 'General',
          latitude: user.latitude || user.businessLatitude,
          longitude: user.longitude || user.businessLongitude,
          address: user.fullAddress || user.address || user.location,
          photos: user.photos || (user.profilePicture ? [user.profilePicture] : []),
          profilePicture: user.profilePicture || '',
          coverImage: user.coverImage || '',
          approvalStatus: user.approvalStatus,
          isActive: user.isActive !== false,
          user: user,
        };

        if (isOnlineVal) {
          ioInstance.emit('SUPPLIER_ONLINE', storePayload);
          ioInstance.emit('supplier_online', storePayload);
          ioInstance.emit('STORE_ONLINE', storePayload);
          ioInstance.emit('NEW_STORE_AVAILABILITY', storePayload);
        } else {
          ioInstance.emit('SUPPLIER_OFFLINE', storePayload);
          ioInstance.emit('supplier_offline', storePayload);
          ioInstance.emit('STORE_OFFLINE', storePayload);
          ioInstance.emit('STORE_WENT_OFFLINE', storePayload);
        }

        ioInstance.emit('CUSTOMER_STORE_LIST_UPDATED', storePayload);
        ioInstance.emit('STORE_VISIBILITY_UPDATED', storePayload);
        ioInstance.emit('store_visibility_updated', storePayload);
        ioInstance.emit('HOTSPOTS_UPDATED', storePayload);
        ioInstance.emit('hotspots_updated', storePayload);
        ioInstance.emit('RESTAURANT_UPDATED', storePayload);
        ioInstance.emit('restaurant_status_changed', storePayload);
        ioInstance.emit('supplier_status_changed', storePayload);
      } else {
        ioInstance.to('admin_tracking').emit('customer_status_admin', { customerId: userId, isOnline: isOnlineVal, role: 'customer' });
      }
    }

    if (isRider) {
      console.log(`[RIDER STATUS SUCCESS] Rider updated ${userId}: rider_status='${targetStatus}', isOnline=${isOnlineVal}`);
    } else {
      console.log(`[RESTAURANT STATUS SUCCESS] Restaurant updated ${userId}: restaurant_status='${targetStatus}', isOnline=${isOnlineVal}`);
    }

    return res.json({
      success: true,
      message: `${isRider ? 'Rider' : 'Restaurant'} status updated to ${targetStatus}`,
      status: targetStatus,
      rider_status: user.rider_status,
      restaurant_status: user.restaurant_status,
      isOnline: isOnlineVal,
      user
    });
  } catch (error) {
    console.error(`[STATUS API ERROR]`, error);
    return res.status(500).json({ success: false, message: 'Failed to update status in database' });
  }
};



const buildRestaurantsList = async () => {
  const MenuItem = require('../models/MenuItem');
  // 1. STRICT PRIVACY & ELIGIBILITY: Fetch ONLY approved, active registered suppliers, stores & restaurants.
  const restaurants = await User.find({
    role: { $in: ['supplier', 'restaurant', 'seller_partner', 'merchant', 'store', 'Supplier', 'Seller', 'Restaurant'] },
    isSuspended: { $ne: true },
    isActive: { $ne: false },
    approvalStatus: { $in: ['APPROVED', 'approved'] },
  })
    .select('role isActive isSuspended name username restaurantName ownerName phoneNumber phone email location address fullAddress businessAddress businessLocation categoryName businessCategoryName businessCategoryId businessType business_type partnerType partnerId supplierId restaurant_status isOnline latitude longitude businessLatitude businessLongitude locationCoords currentDeviceLocation approvalStatus profilePicture coverImage supplierPhotos storePhotos supplierLottieAnimation permanentStoreLocation photos rating ratingCount reviewsCount description bio openingTime closingTime createdAt')
    .sort({ _id: -1 })
    .lean();

  const validRestaurants = (restaurants || []).filter((r) => {
    const roleStr = String(r.role || '').toLowerCase();
    const isExcluded =
      roleStr === 'customer' ||
      roleStr === 'user' ||
      roleStr === 'client' ||
      roleStr === 'rider' ||
      roleStr === 'delivery_partner' ||
      roleStr === 'driver' ||
      roleStr === 'admin';
    if (isExcluded) return false;
    if (r.isActive === false || r.isSuspended === true) return false;
    const appStatus = String(r.approvalStatus || '').toUpperCase();
    if (appStatus !== 'APPROVED') return false;
    const cat = String(r.businessCategoryName || r.categoryName || r.businessType || '').trim();
    if (!cat) return false;
    return true;
  });

  if (!validRestaurants.length) {
    return { success: true, count: 0, restaurants: [] };
  }

  const restoIds = validRestaurants.map((r) => r._id);
  const stringIds = restoIds.map((id) => String(id));
  const allIds = [...restoIds, ...stringIds];

  const allItems = await MenuItem.find({
    restaurantId: { $in: allIds },
    isAvailable: { $ne: false },
  })
    .select('name price category image isVeg isAvailable restaurantId description isRefundable refundPolicy details isSpicy videoUrl menuVideo')
    .sort({ _id: -1 })
    .lean();

  const itemsByResto = new Map();
  allItems.forEach((item) => {
    const key = String(item.restaurantId);
    if (!itemsByResto.has(key)) {
      itemsByResto.set(key, []);
    }
    itemsByResto.get(key).push(item);
  });

  const restaurantsWithItems = validRestaurants.map((resto) => {
    const items = itemsByResto.get(String(resto._id)) || [];
    const itemImages = items
      .map((i) => i.image)
      .filter((img) => Boolean(img && typeof img === 'string' && img.trim() && !img.trim().startsWith('data:image')));
    const featuredItem = items.find((i) => i.image && i.image.trim()) || items[0] || null;

    const candidatePhotos = [];
    if (resto.profilePicture && typeof resto.profilePicture === 'string' && resto.profilePicture.trim() && !resto.profilePicture.startsWith('data:image')) {
      candidatePhotos.push(resto.profilePicture.trim());
    }
    if (resto.coverImage && typeof resto.coverImage === 'string' && resto.coverImage.trim() && !resto.coverImage.startsWith('data:image')) {
      candidatePhotos.push(resto.coverImage.trim());
    }
    if (Array.isArray(resto.supplierPhotos)) {
      candidatePhotos.push(...resto.supplierPhotos.filter(p => typeof p === 'string' && p.trim() && !p.startsWith('data:image')));
    }
    if (Array.isArray(resto.photos)) {
      candidatePhotos.push(...resto.photos.filter(p => typeof p === 'string' && p.trim() && !p.startsWith('data:image')));
    }
    if (itemImages && itemImages.length > 0) candidatePhotos.push(...itemImages);

    const seenPhotos = new Set();
    const storePhotos = [];
    for (const p of candidatePhotos) {
      if (typeof p === 'string' && p.trim() && !seenPhotos.has(p.trim())) {
        seenPhotos.add(p.trim());
        storePhotos.push(p.trim());
      }
    }
    const finalStoreImages = storePhotos.slice(0, 5);
    const storeImage = finalStoreImages[0] || null;

    const isOnlineVal = (resto.restaurant_status !== undefined && resto.restaurant_status !== null)
      ? resto.restaurant_status === 'online'
      : Boolean(resto.isOnline === true || resto.status === 'online');

    const realRating = (resto.rating !== undefined && resto.rating !== null && Number(resto.rating) > 0)
      ? Number(Number(resto.rating).toFixed(1))
      : null;
    const realReviewCount = Number(resto.reviewsCount || resto.ratingCount || 0);

    const cleanResto = { ...resto };
    delete cleanResto.photos;

    return {
      ...cleanResto,
      isOnline: isOnlineVal,
      restaurant_status: isOnlineVal ? 'online' : 'offline',
      image: storeImage,
      images: finalStoreImages,
      photos: finalStoreImages,
      supplierPhotos: finalStoreImages,
      storePhotos: (Array.isArray(resto.storePhotos) && resto.storePhotos.length > 0)
        ? resto.storePhotos.filter((p) => typeof p === 'string' && !p.startsWith('data:image')).slice(0, 3)
        : finalStoreImages.slice(0, 3),
      supplierLottieAnimation: resto.supplierLottieAnimation && resto.supplierLottieAnimation.isActive !== false ? resto.supplierLottieAnimation : null,
      permanentStoreLocation: resto.permanentStoreLocation || null,
      rating: realRating,
      reviewCount: realReviewCount,
      reviewsCount: realReviewCount,
      menuItems: items,
      itemImages,
      featuredItemImage: featuredItem && featuredItem.image ? featuredItem.image : null,
      featuredItemName: featuredItem ? featuredItem.name : null,
    };
  });

  return { success: true, count: restaurantsWithItems.length, restaurants: restaurantsWithItems };
};

// Warm up cache in background immediately
setTimeout(() => {
  buildRestaurantsList().then((data) => {
    if (data && data.success) {
      cachedRestaurantsData = data;
      lastRestaurantsCacheTime = Date.now();
      console.log(`[RESTAURANTS CACHE PREWARMED] Loaded ${data.restaurants.length} stores into memory`);
    }
  }).catch((err) => console.log('[CACHE PREWARM NOTICE]', err.message));
}, 1000);

// Haversine formula to compute distance in KM between two coordinates
function calculateHaversineDistanceKm(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return null;
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);
  if (isNaN(nLat1) || isNaN(nLon1) || isNaN(nLat2) || isNaN(nLon2)) return null;
  if ((nLat1 === 0 && nLon1 === 0) || (nLat2 === 0 && nLon2 === 0)) return null;
  if (nLat1 < -90 || nLat1 > 90 || nLon1 < -180 || nLon1 > 180) return null;
  if (nLat2 < -90 || nLat2 > 90 || nLon2 < -180 || nLon2 > 180) return null;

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
  const dist = R * c;
  return Number(dist.toFixed(2));
}

// @desc    Get all online & registered restaurants/suppliers from database with item images and 5KM distance filtering
// @route   GET /api/profile/restaurants
// @access  Public / Private
const getOnlineRestaurants = async (req, res) => {
  try {
    const forceRefresh = req.query.force === 'true' || req.query.refresh === '1';

    // Parse Customer Coordinates if provided (e.g. from GPS or manual address selection)
    const rawLat = req.query.lat || req.query.latitude;
    const rawLon = req.query.lng || req.query.lon || req.query.longitude;
    const hasCustomerCoords = Boolean(
      rawLat && rawLon && !isNaN(Number(rawLat)) && !isNaN(Number(rawLon)) && Number(rawLat) !== 0 && Number(rawLon) !== 0
    );
    const customerLat = hasCustomerCoords ? Number(rawLat) : null;
    const customerLon = hasCustomerCoords ? Number(rawLon) : null;
    const requestedRadius = Number(req.query.radius || req.query.maxDistance || 5.0);
    const maxRadiusKm = (!isNaN(requestedRadius) && requestedRadius > 0) ? Math.min(requestedRadius, 5.0) : 5.0;
    const onlyOnline = req.query.onlineOnly === 'true' || req.query.includeOffline === 'false';

    // 1. Fetch fresh or cached base restaurants list
    let allData = null;
    if (!forceRefresh && cachedRestaurantsData && (Date.now() - lastRestaurantsCacheTime < RESTAURANTS_CACHE_TTL)) {
      allData = cachedRestaurantsData;
    } else {
      const freshData = await buildRestaurantsList();
      if (freshData && freshData.success) {
        cachedRestaurantsData = freshData;
        lastRestaurantsCacheTime = Date.now();
        allData = freshData;
      } else if (cachedRestaurantsData) {
        allData = cachedRestaurantsData;
      }
    }

    const baseList = (allData && Array.isArray(allData.restaurants)) ? allData.restaurants : [];

    // 2. Location-Based 5.0 KM Haversine Filtering (when customer coordinates are provided)
    if (hasCustomerCoords) {
      const eligibleRestaurants = [];

      for (const resto of baseList) {
        if (onlyOnline && !resto.isOnline) {
          continue;
        }
        // Extract authentic coordinates of restaurant (prioritize permanent store location)
        const rLat = Number(
          resto.permanentStoreLocation?.latitude ??
          resto.businessLatitude ??
          resto.latitude ??
          resto.locationCoords?.latitude ??
          resto.locationCoords?.lat ??
          0
        );
        const rLon = Number(
          resto.permanentStoreLocation?.longitude ??
          resto.businessLongitude ??
          resto.longitude ??
          resto.locationCoords?.longitude ??
          resto.locationCoords?.lon ??
          resto.locationCoords?.lng ??
          0
        );

        // Strict Requirement: Restaurant coordinates missing or invalid (0 / NaN) => EXCLUDE
        if (!rLat || !rLon || rLat === 0 || rLon === 0 || isNaN(rLat) || isNaN(rLon)) {
          continue;
        }

        // ZERO DUMMY LOCATION - Drop dummy Bhopal placeholder coords
        if (Math.abs(rLat - 23.2505) < 0.0001 && Math.abs(rLon - 77.4065) < 0.0001) {
          continue;
        }

        // Strict Requirement #3: Use straight-line Haversine formula for 5.0 KM radius check
        const straightLineKm = calculateHaversineDistanceKm(customerLat, customerLon, rLat, rLon);
        if (straightLineKm === null || isNaN(straightLineKm) || straightLineKm > maxRadiusKm) {
          continue;
        }

        const distanceKm = straightLineKm;
        const distanceText = distanceKm < 1.0 ? `${Math.round(distanceKm * 1000)} m` : `${distanceKm.toFixed(1)} km`;
        const deliveryMins = Math.max(10, Math.round(distanceKm * 4 + 12));
        const deliveryTimeText = `${deliveryMins}-${deliveryMins + 8} min`;

        eligibleRestaurants.push({
          ...resto,
          latitude: rLat,
          longitude: rLon,
          distanceKm,
          straightLineDistanceKm: distanceKm,
          distanceText,
          deliveryTime: deliveryTimeText,
          deliveryTimeText,
          isRoadDistance: false,
          routeSource: 'HAVERSINE_5KM',
        });
      }

      // Sort by straight-line distance ascending (nearest first)
      eligibleRestaurants.sort((a, b) => (a.distanceKm || 0) - (b.distanceKm || 0));

      const limit = Math.min(Number(req.query.limit) || 100, 200);
      const page = Math.max(Number(req.query.page) || 1, 1);
      const paginated = eligibleRestaurants.slice((page - 1) * limit, page * limit);

      return res.json({
        success: true,
        count: paginated.length,
        totalEligible: eligibleRestaurants.length,
        page,
        limit,
        radiusKm: maxRadiusKm,
        customerCoords: { latitude: customerLat, longitude: customerLon },
        restaurants: paginated,
      });
    }

    // Fallback: If no coordinates supplied in query (e.g. admin or general non-geo query)
    if (allData) {
      return res.json(allData);
    }

    return res.json({ success: true, count: 0, restaurants: [] });
  } catch (error) {
    console.error('[GET ONLINE RESTAURANTS ERROR]', error);
    if (cachedRestaurantsData) {
      return res.json(cachedRestaurantsData);
    }
    res.status(500).json({ success: false, message: 'Failed to fetch restaurants' });
  }
};

// @desc    Save/Bookmark or Unsave Restaurant in MongoDB
// @route   POST /api/profile/save-restaurant
// @access  Public/Private
const toggleSaveRestaurant = async (req, res) => {
  try {
    const { restaurantId, customerId } = req.body;
    const cId = customerId || (req.user ? (req.user._id || req.user.id) : null);

    if (!cId || !restaurantId) {
      return res.status(400).json({ success: false, message: 'customerId and restaurantId required' });
    }

    const user = await User.findById(cId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    if (!user.savedRestaurants) user.savedRestaurants = [];
    const index = user.savedRestaurants.findIndex((id) => String(id) === String(restaurantId));
    let isSaved = false;

    if (index > -1) {
      user.savedRestaurants.splice(index, 1);
      isSaved = false;
    } else {
      user.savedRestaurants.push(restaurantId);
      isSaved = true;
    }

    await user.save();
    return res.json({
      success: true,
      isSaved,
      message: isSaved ? 'Restaurant saved' : 'Restaurant removed from saved',
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// @desc    Check if restaurant is saved
// @route   GET /api/profile/is-saved/:restaurantId
const isRestaurantSaved = async (req, res) => {
  try {
    const { restaurantId } = req.params;
    const cId = req.query.customerId || (req.user ? (req.user._id || req.user.id) : null);

    if (!cId || !restaurantId) {
      return res.json({ success: true, isSaved: false });
    }

    const user = await User.findById(cId);
    const isSaved =
      user && user.savedRestaurants
        ? user.savedRestaurants.some((id) => String(id) === String(restaurantId))
        : false;
    return res.json({ success: true, isSaved });
  } catch (err) {
    return res.json({ success: true, isSaved: false });
  }
};

// @desc    Hide restaurant for customer in MongoDB
// @route   POST /api/profile/hide-restaurant
const hideRestaurant = async (req, res) => {
  try {
    const { restaurantId, customerId } = req.body;
    const cId = customerId || (req.user ? (req.user._id || req.user.id) : null);

    if (!cId || !restaurantId) {
      return res.status(400).json({ success: false, message: 'customerId and restaurantId required' });
    }

    const user = await User.findById(cId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }

    if (!user.hiddenRestaurants) user.hiddenRestaurants = [];
    if (!user.hiddenRestaurants.some((id) => String(id) === String(restaurantId))) {
      user.hiddenRestaurants.push(restaurantId);
      await user.save();
    }

    return res.json({ success: true, message: 'Restaurant hidden for this customer' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// @desc    Update Supplier / Store Location directly
// @route   PUT /api/profile/supplier-location
// @access  Public / Optional Protect
const updateSupplierLocation = async (req, res, next) => {
  try {
    const { normalizeRole } = require('../utils/identityHelper');
    const authRole = req.user ? normalizeRole(req.user.role) : '';
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    if (authRole !== 'admin') {
      return res.status(403).json({
        success: false,
        code: 'LOCATION_LOCKED',
        locationLocked: true,
        message: 'Only an Admin can change a supplier location after registration.',
      });
    }

    let user = null;
    const targetId = (req.user && authRole !== 'admin')
      ? (req.user._id || req.user.id)
      : (req.body.supplierId || req.body.partnerId || req.body.userId || req.body.restaurantId || (req.user && (req.user._id || req.user.id)));

    if (targetId && mongoose.Types.ObjectId.isValid(targetId)) {
      user = await User.findById(targetId);
    }
    if (!user && targetId) {
      user = await User.findOne({
        $or: [
          { partnerId: targetId },
          { supplierId: targetId },
          { phoneNumber: targetId },
          { phone: targetId },
          { username: targetId },
        ]
      });
    }
    if (!user && req.user && (req.user._id || req.user.id)) {
      user = await User.findById(req.user._id || req.user.id);
    }

    if (!user) {
      return res.status(404).json({ success: false, message: 'Supplier profile not found' });
    }

    // MANDATORY REQUIREMENT 1: LOCATION LOCK SECURITY
    // If location is locked, reject any supplier update attempt with HTTP 403 Forbidden!
    if (user.locationLocked && authRole !== 'admin') {
      console.warn(`🔒 [LOCATION LOCKED 403] Blocked update attempt for locked store ${user._id} by role ${authRole}`);
      return res.status(403).json({
        success: false,
        error: 'Store location is permanently locked. Only Admin can update permanent store location.',
        message: 'दुकान की लोकेशन लॉक हो चुकी है। बदलाव केवल मेन एडमिन पैनल से एडमिन अप्रूवल के बाद हो सकता है।',
        code: 'LOCATION_LOCKED',
        locationLocked: true,
      });
    }

    const lat = Number(req.body.latitude || req.body.businessLatitude || req.body.lat || (req.body.locationCoords && req.body.locationCoords.latitude) || 0);
    const lon = Number(req.body.longitude || req.body.businessLongitude || req.body.lon || req.body.lng || (req.body.locationCoords && req.body.locationCoords.longitude) || 0);
    const accuracy = Number(req.body.accuracy || req.body.locationAccuracy) || 10;

    // Reject poor accuracy for supplier (> 20 meters)
    if (authRole !== 'admin' && accuracy > 20) {
      return res.status(400).json({
        success: false,
        error: 'POOR_GPS_ACCURACY',
        message: 'लोकेशन ठीक नहीं मिल रही, कृपया खुली जगह पर जाएँ और दोबारा कोशिश करें।',
        accuracy,
        maxAllowedAccuracy: 20,
      });
    }

    let rawAddr = req.body.fullAddress || req.body.address || req.body.location || req.body.businessAddress || '';
    if (typeof rawAddr === 'object' && rawAddr !== null) {
      rawAddr = rawAddr.fullAddress || rawAddr.address || rawAddr.location || '';
    }
    const resolvedAddr = String(rawAddr || '').trim();

    const oldLoc = {
      latitude: user.latitude || user.businessLatitude,
      longitude: user.longitude || user.businessLongitude,
      address: user.address || user.businessAddress,
    };

    if (!isNaN(lat) && lat !== 0) {
      user.latitude = lat;
      user.businessLatitude = lat;
    }
    if (!isNaN(lon) && lon !== 0) {
      user.longitude = lon;
      user.businessLongitude = lon;
    }
    if (user.latitude && user.longitude) {
      user.locationCoords = { latitude: user.latitude, longitude: user.longitude };
      user.location = {
        type: 'Point',
        coordinates: [user.longitude, user.latitude],
      };
      user.storeLocation = {
        type: 'Point',
        coordinates: [user.longitude, user.latitude],
      };
      user.liveLocation = {
        type: 'Point',
        coordinates: [user.longitude, user.latitude],
      };
      user.locationAccuracy = accuracy;
      user.locationSetAt = new Date();
      user.locationLocked = true;
      user.permanentStoreLocation = {
        latitude: user.latitude,
        longitude: user.longitude,
        formattedAddress: resolvedAddr || user.address || '',
        accuracy: accuracy,
        confirmedAt: new Date(),
        isConfirmed: true,
      };
    }
    if (resolvedAddr && resolvedAddr !== '[object Object]') {
      user.address = resolvedAddr;
      user.fullAddress = resolvedAddr;
      user.businessAddress = resolvedAddr;
      user.businessLocation = resolvedAddr;
    }

    user.markModified('permanentStoreLocation');
    user.markModified('storeLocation');
    user.markModified('location');
    await user.save();
    invalidateRestaurantsCache();

    // Audit log
    await LocationAuditLog.create({
      entityType: 'STORE',
      entityId: user._id,
      entityName: user.restaurantName || user.name || 'Store',
      changedBy: req.user ? (req.user._id || req.user.id) : user._id,
      changedByName: req.user ? (req.user.name || req.user.username) : user.name,
      changedByRole: authRole || 'supplier',
      oldLocation: oldLoc,
      newLocation: { latitude: user.latitude, longitude: user.longitude, address: user.address, coordinates: [user.longitude, user.latitude] },
      accuracy,
      reason: req.body.reason || 'Store location updated and permanently locked',
      ipAddress: req.ip || req.headers['x-forwarded-for'] || '',
      userAgent: req.headers['user-agent'] || '',
    });

    console.log(`[SUPPLIER PERMANENT LOCATION LOCKED] Supplier ${user._id} (${user.name}): Lat=${user.latitude}, Lon=${user.longitude}, Addr='${user.address}'`);

    const socketIO = ioInstance || req.app.get('io');
    if (socketIO) {
      const payload = {
        restaurantId: String(user._id),
        id: String(user._id),
        userId: String(user._id),
        supplierId: String(user._id),
        partnerId: user.partnerId,
        latitude: user.latitude,
        longitude: user.longitude,
        businessLatitude: user.businessLatitude || user.latitude,
        businessLongitude: user.businessLongitude || user.longitude,
        address: user.address,
        fullAddress: user.fullAddress,
        location: user.location,
        locationLocked: true,
        user,
      };
      socketIO.emit('restaurant_location_updated', payload);
      socketIO.emit('update_restaurant_location', payload);
      socketIO.emit('RESTAURANT_LOCATION_UPDATED', payload);
      socketIO.emit('RESTAURANT_UPDATED', payload);
      emitStoreVisibilityEvent(socketIO, user, 'location');
    }

    return res.json({
      success: true,
      message: 'Store location updated and locked successfully',
      latitude: user.latitude,
      longitude: user.longitude,
      address: user.address,
      fullAddress: user.fullAddress,
      locationLocked: true,
      locationAccuracy: user.locationAccuracy,
      locationSetAt: user.locationSetAt,
      storeLocation: user.storeLocation,
      permanentStoreLocation: user.permanentStoreLocation,
      user,
    });
  } catch (err) {
    console.error('[SUPPLIER LOCATION ERROR]:', err);
    return res.status(500).json({ success: false, message: 'Server error updating location' });
  }
};

// ── SPEC PART 2: CONFIRM PERMANENT SUPPLIER STORE LOCATION ──────────────
const setSupplierPermanentLocation = async (req, res) => {
  try {
    const { normalizeRole } = require('../utils/identityHelper');
    const authId = req.user ? String(req.user._id || req.user.id || '') : '';
    const authRole = req.user ? normalizeRole(req.user.role) : '';
    if (!authId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    if (authRole !== 'admin') {
      return res.status(403).json({
        success: false,
        code: 'LOCATION_LOCKED',
        locationLocked: true,
        message: 'Only an Admin can change a supplier location after registration.',
      });
    }
    let user = null;
    const targetId = (authRole === 'admin')
      ? (req.body.supplierId || req.body.partnerId || req.body.userId || authId)
      : authId;

    if (targetId && mongoose.Types.ObjectId.isValid(targetId)) {
      user = await User.findById(targetId);
    }

    if (!user) {
      return res.status(404).json({ success: false, message: 'Supplier profile not found' });
    }
    if (normalizeRole(user.role) !== 'supplier' && authRole !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Suppliers can set store permanent location.' });
    }

    // MANDATORY REQUIREMENT 1: LOCATION LOCK SECURITY
    // Once locked, supplier token cannot update store location! HTTP 403 Forbidden
    if (user.locationLocked && authRole !== 'admin') {
      console.warn(`🔒 [LOCATION LOCKED 403] Permanent location reset blocked for locked store ${user._id} by role ${authRole}`);
      return res.status(403).json({
        success: false,
        error: 'Store location is permanently locked. Only Admin can update permanent store location.',
        message: 'दुकान की लोकेशन लॉक हो चुकी है। बदलाव केवल मेन एडमिन पैनल से एडमिन अप्रूवल के बाद हो सकता है।',
        code: 'LOCATION_LOCKED',
        locationLocked: true,
      });
    }

    const lat = Number(req.body.latitude || req.body.lat);
    const lon = Number(req.body.longitude || req.body.lon || req.body.lng);
    const accuracy = Number(req.body.accuracy) || 10;
    const address = String(req.body.formattedAddress || req.body.address || req.body.fullAddress || '').trim();

    // REQUIREMENT 1: GPS Accuracy <= 20 meters
    if (authRole !== 'admin' && accuracy > 20) {
      return res.status(400).json({
        success: false,
        error: 'POOR_GPS_ACCURACY',
        message: 'लोकेशन ठीक नहीं मिल रही, कृपया खुली जगह पर जाएँ और दोबारा कोशिश करें।',
        accuracy,
        maxAllowedAccuracy: 20,
      });
    }

    // SPEC PART 1: ZERO DUMMY LOCATION ENFORCEMENT
    if (!lat || !lon || isNaN(lat) || isNaN(lon) || (lat === 0 && lon === 0)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid coordinates: GPS latitude and longitude are required. Zero dummy location policy is enforced.'
      });
    }

    // Reject known dummy coordinates
    if (Math.abs(lat - 23.2505) < 0.0001 && Math.abs(lon - 77.4065) < 0.0001) {
      return res.status(400).json({
        success: false,
        message: 'Placeholder or simulated coordinates rejected. Please allow device GPS to capture your authentic store location.'
      });
    }

    const oldLoc = {
      latitude: user.latitude || user.businessLatitude,
      longitude: user.longitude || user.businessLongitude,
      address: user.address || user.businessAddress,
    };

    // Save permanent locked store location according to MongoDB GeoJSON structure
    user.location = {
      type: 'Point',
      coordinates: [lon, lat],
    };
    user.storeLocation = {
      type: 'Point',
      coordinates: [lon, lat],
    };
    user.locationAccuracy = accuracy;
    user.locationSetAt = new Date();
    user.locationLocked = true;

    user.permanentStoreLocation = {
      latitude: lat,
      longitude: lon,
      formattedAddress: address,
      accuracy: accuracy,
      confirmedAt: new Date(),
      isConfirmed: true,
    };

    // Keep primary legacy fields synced for backward compatibility
    user.latitude = lat;
    user.longitude = lon;
    user.businessLatitude = lat;
    user.businessLongitude = lon;
    if (address) {
      user.businessAddress = address;
      user.address = address;
      user.fullAddress = address;
    }
    user.locationCoords = { latitude: lat, longitude: lon };
    user.liveLocation = {
      type: 'Point',
      coordinates: [lon, lat],
    };

    user.markModified('permanentStoreLocation');
    user.markModified('storeLocation');
    user.markModified('location');
    await user.save();
    invalidateRestaurantsCache();

    // Audit Log Entry
    await LocationAuditLog.create({
      entityType: 'STORE',
      entityId: user._id,
      entityName: user.restaurantName || user.name || 'Store',
      changedBy: req.user ? (req.user._id || req.user.id) : user._id,
      changedByName: req.user ? (req.user.name || req.user.username) : user.name,
      changedByRole: authRole || 'supplier',
      oldLocation: oldLoc,
      newLocation: { latitude: lat, longitude: lon, address, coordinates: [lon, lat] },
      accuracy,
      reason: req.body.reason || 'Supplier permanent store location confirmed and locked',
      ipAddress: req.ip || req.headers['x-forwarded-for'] || '',
      userAgent: req.headers['user-agent'] || '',
    });

    // Broadcast real-time socket event
    const socketIO = io || global.io;
    if (socketIO) {
      const payload = {
        supplierId: user._id,
        restaurantId: user._id,
        permanentStoreLocation: user.permanentStoreLocation,
        locationLocked: true,
        latitude: lat,
        longitude: lon,
        address,
      };
      socketIO.emit('supplier_permanent_location_updated', payload);
      socketIO.emit('restaurant_location_updated', payload);
      emitStoreVisibilityEvent(socketIO, user, 'location');
    }

    return res.json({
      success: true,
      message: 'Supplier permanent store location confirmed and locked successfully.',
      locationLocked: true,
      locationAccuracy: user.locationAccuracy,
      locationSetAt: user.locationSetAt,
      storeLocation: user.storeLocation,
      permanentStoreLocation: user.permanentStoreLocation,
    });
  } catch (err) {
    console.error('[PERMANENT STORE LOCATION ERROR]:', err);
    return res.status(500).json({ success: false, message: 'Server error saving permanent location' });
  }
};
// ── SPEC PART 8: SUPPLIER THREE STORE PHOTOS SHOWCASE ───────────────────
const uploadThreeStorePhotos = async (req, res) => {
  try {
    const { normalizeRole } = require('../utils/identityHelper');
    const authId = req.user ? String(req.user._id || req.user.id || '') : '';
    const authRole = req.user ? normalizeRole(req.user.role) : '';
    if (!authId) return res.status(401).json({ success: false, message: 'Authentication required' });

    const targetId = (authRole === 'admin')
      ? (req.body.supplierId || req.body.partnerId || req.body.userId || authId)
      : authId;

    const user = targetId && mongoose.Types.ObjectId.isValid(targetId) ? await User.findById(targetId) : null;
    if (!user) {
      return res.status(404).json({ success: false, message: 'Supplier profile not found' });
    }
    if (normalizeRole(user.role) !== 'supplier' && authRole !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Suppliers can update store showcase photos.' });
    }

    let newPhotos = [];
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      newPhotos = req.files.map(f => `/uploads/${f.filename}`);
    } else if (req.file) {
      newPhotos = [`/uploads/${req.file.filename}`];
    } else if (req.body.photos) {
      const pBody = typeof req.body.photos === 'string' ? JSON.parse(req.body.photos) : req.body.photos;
      if (Array.isArray(pBody)) newPhotos = pBody;
    }

    // Support explicit retained existingUrls from frontend
    let retainedExisting = [];
    if (req.body.existingUrls) {
      if (Array.isArray(req.body.existingUrls)) {
        retainedExisting = req.body.existingUrls;
      } else if (typeof req.body.existingUrls === 'string') {
        try {
          const parsed = JSON.parse(req.body.existingUrls);
          retainedExisting = Array.isArray(parsed) ? parsed : [req.body.existingUrls];
        } catch (_) {
          retainedExisting = [req.body.existingUrls];
        }
      }
    } else if (req.body.cleanReplace) {
      retainedExisting = [];
    } else {
      retainedExisting = Array.isArray(user.storePhotos) ? user.storePhotos : [];
    }

    // Filter out dummy/sample/placeholder images
    retainedExisting = retainedExisting.filter(url => {
      const s = String(url).toLowerCase();
      return !s.includes('dummy') && !s.includes('sample') && !s.includes('placeholder') && !s.includes('default');
    });

    const combined = [...retainedExisting, ...newPhotos].filter(Boolean).slice(0, 3);

    user.storePhotos = combined;
    user.supplierPhotos = combined;
    if (!user.coverImage && combined.length > 0) {
      user.coverImage = combined[0];
    }

    user.markModified('storePhotos');
    user.markModified('supplierPhotos');
    await user.save();
    invalidateRestaurantsCache();

    // Broadcast real-time update
    const socketIO = io || global.io;
    if (socketIO) {
      socketIO.emit('supplier_showcase_updated', {
        supplierId: user._id,
        storePhotos: user.storePhotos,
      });
    }

    return res.json({
      success: true,
      message: 'Store photos updated successfully (exactly 3 showcase images).',
      storePhotos: user.storePhotos,
    });
  } catch (err) {
    console.error('[STORE PHOTOS ERROR]:', err);
    return res.status(500).json({ success: false, message: 'Server error saving store photos' });
  }
};

// ── SPEC PART 9: SUPPLIER VIDEO LOTTIE JSON UPLOAD ───────────────────────
const uploadStoreLottie = async (req, res) => {
  try {
    const { normalizeRole } = require('../utils/identityHelper');
    const authId = req.user ? String(req.user._id || req.user.id || '') : '';
    const authRole = req.user ? normalizeRole(req.user.role) : '';
    if (!authId) return res.status(401).json({ success: false, message: 'Authentication required' });

    const targetId = (authRole === 'admin')
      ? (req.body.supplierId || req.body.partnerId || req.body.userId || authId)
      : authId;

    const user = targetId && mongoose.Types.ObjectId.isValid(targetId) ? await User.findById(targetId) : null;
    if (!user) {
      return res.status(404).json({ success: false, message: 'Supplier profile not found' });
    }
    if (normalizeRole(user.role) !== 'supplier' && authRole !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Suppliers can update store animations.' });
    }

    // Case A: Toggle Active State
    if (req.body.toggleOnly !== undefined || (req.body.isActive !== undefined && !req.file && !req.body.rawJson)) {
      if (!user.supplierLottieAnimation) {
        user.supplierLottieAnimation = {};
      }
      user.supplierLottieAnimation.isActive = req.body.isActive !== undefined ? Boolean(req.body.isActive) : !user.supplierLottieAnimation.isActive;
      user.supplierLottieAnimation.updatedAt = new Date();
      user.markModified('supplierLottieAnimation');
      await user.save();
      invalidateRestaurantsCache();
      const socketIO = io || global.io;
      if (socketIO) {
        socketIO.emit('supplier_showcase_updated', {
          supplierId: user._id,
          supplierLottieAnimation: user.supplierLottieAnimation,
        });
      }
      return res.json({
        success: true,
        message: `Store animation ${user.supplierLottieAnimation.isActive ? 'enabled' : 'disabled'} successfully.`,
        supplierLottieAnimation: user.supplierLottieAnimation,
      });
    }

    // Case B: Raw JSON Body or File Upload
    let lottieUrl = '';
    let fileSize = 0;

    if (req.file) {
      const uploadPath = req.file.path || path.join(__dirname, '../uploads', req.file.filename);
      try {
        const rawContent = fs.readFileSync(uploadPath, 'utf8');
        if (rawContent.includes('<script') || rawContent.includes('javascript:')) {
          fs.unlinkSync(uploadPath);
          return res.status(400).json({ success: false, message: 'Executable script injections are strictly forbidden.' });
        }
        const parsedJson = JSON.parse(rawContent);
        if (!parsedJson || typeof parsedJson !== 'object') {
          fs.unlinkSync(uploadPath);
          return res.status(400).json({ success: false, message: 'Invalid JSON file: File must contain a valid JSON object.' });
        }
      } catch (parseErr) {
        if (fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath);
        return res.status(400).json({ success: false, message: `JSON syntax error: ${parseErr.message}` });
      }
      lottieUrl = `/uploads/${req.file.filename}`;
      fileSize = req.file.size;
    } else if (req.body.rawJson) {
      const raw = typeof req.body.rawJson === 'string' ? req.body.rawJson : JSON.stringify(req.body.rawJson);
      if (raw.includes('<script') || raw.includes('javascript:')) {
        return res.status(400).json({ success: false, message: 'Executable script injections are strictly forbidden.' });
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          return res.status(400).json({ success: false, message: 'Invalid JSON file: File must contain a valid JSON object.' });
        }
      } catch (parseErr) {
        return res.status(400).json({ success: false, message: `Invalid Lottie JSON: ${parseErr.message}` });
      }
      const filename = `store_lottie_${Date.now()}_${Math.random().toString(36).substring(7)}.json`;
      const uploadPath = path.join(__dirname, '../uploads', filename);
      await fs.promises.writeFile(uploadPath, raw, 'utf8');
      lottieUrl = `/uploads/${filename}`;
      fileSize = Buffer.byteLength(raw, 'utf8');
    } else {
      return res.status(400).json({ success: false, message: 'Please provide a Lottie JSON file or JSON content to upload' });
    }

    const newAnimation = {
      url: lottieUrl,
      rawJson: null,
      title: req.body.title || 'Store Video Animation',
      isActive: true,
      fileSize: fileSize,
      updatedAt: new Date(),
    };

    // Fast atomic update
    await User.findByIdAndUpdate(
      user._id,
      { $set: { supplierLottieAnimation: newAnimation } }
    );

    try { invalidateRestaurantsCache(); } catch (_) {}

    // Broadcast real-time socket
    const socketIO = io || global.io;
    if (socketIO) {
      socketIO.emit('supplier_showcase_updated', {
        supplierId: user._id,
        supplierLottieAnimation: newAnimation,
      });
    }

    return res.json({
      success: true,
      message: 'Store video Lottie animation uploaded and verified successfully.',
      supplierLottieAnimation: newAnimation,
    });
  } catch (err) {
    console.error('[STORE LOTTIE ERROR]:', err);
    return res.status(500).json({ success: false, message: 'Server error saving Lottie animation' });
  }
};

// ── SPEC PART 9: TOGGLE / REMOVE STORE LOTTIE ────────────────────────────
const removeStoreLottie = async (req, res) => {
  try {
    const { normalizeRole } = require('../utils/identityHelper');
    const authId = req.user ? String(req.user._id || req.user.id || '') : '';
    const authRole = req.user ? normalizeRole(req.user.role) : '';
    if (!authId) return res.status(401).json({ success: false, message: 'Authentication required' });
    if (authRole !== 'supplier' && authRole !== 'admin') {
      return res.status(403).json({ success: false, message: 'Forbidden: Only Suppliers can remove store animations.' });
    }
    const targetId = (authRole === 'admin' && (req.body.supplierId || req.query.supplierId))
      ? (req.body.supplierId || req.query.supplierId)
      : authId;
    if (!targetId) return res.status(400).json({ success: false, message: 'Supplier ID required' });

    const updatedLottie = {
      url: '',
      rawJson: null,
      title: '',
      isActive: false,
      fileSize: 0,
      updatedAt: new Date(),
    };

    // Fast atomic update without overhead of full document validation
    const user = await User.findByIdAndUpdate(
      targetId,
      { $set: { supplierLottieAnimation: updatedLottie } },
      { new: true, lean: true }
    );
    if (!user) return res.status(404).json({ success: false, message: 'Supplier not found' });

    try { invalidateRestaurantsCache(); } catch (_) {}

    // Broadcast real-time removal across sockets
    const socketIO = io || global.io;
    if (socketIO) {
      socketIO.emit('supplier_showcase_updated', {
        supplierId: targetId,
        supplierLottieAnimation: null,
      });
    }

    return res.json({ success: true, message: 'Store animation removed successfully.', supplierLottieAnimation: null });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ── SPEC PART 10: CUSTOMER STORE SHOWCASE DATA ──────────────────────────
const getStoreShowcase = async (req, res) => {
  try {
    const { supplierId } = req.params;
    let user = null;
    if (mongoose.Types.ObjectId.isValid(supplierId)) {
      user = await User.findById(supplierId).lean();
    }
    if (!user) {
      user = await User.findOne({
        $or: [{ partnerId: supplierId }, { supplierId: supplierId }, { username: supplierId }]
      }).lean();
    }

    if (!user) {
      return res.status(404).json({ success: false, message: 'Store not found' });
    }

    return res.json({
      success: true,
      supplierId: user._id,
      restaurantName: user.restaurantName || user.name || 'Store',
      storePhotos: Array.isArray(user.storePhotos) && user.storePhotos.length > 0 ? user.storePhotos.slice(0, 3) : (user.supplierPhotos || []).slice(0, 3),
      supplierLottieAnimation: user.supplierLottieAnimation && user.supplierLottieAnimation.isActive !== false ? user.supplierLottieAnimation : null,
      permanentStoreLocation: user.permanentStoreLocation || null,
      categoryName: user.categoryName || user.businessCategoryName || '',
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ── SINGLE SOURCE OF TRUTH: SUPPLIER COMPLETED ORDERS COUNT ──
const getSupplierCompletedOrdersCount = async (req, res) => {
  try {
    const { supplierId } = req.params;
    if (!supplierId) {
      return res.status(400).json({ success: false, message: 'Supplier ID is required' });
    }

    const cacheKey = `comp_count_${supplierId}`;
    if (global._compCountCache && global._compCountCache[cacheKey]) {
      const entry = global._compCountCache[cacheKey];
      if (Date.now() - entry.time < 5000) {
        return res.status(200).json({ success: true, supplierId, completedCount: entry.count, cached: true });
      }
    }

    const Booking = require('../models/Booking');
    const idVariants = [supplierId.toString()];
    try {
      const queryOr = [{ partnerId: supplierId }, { supplierId: supplierId }];
      if (mongoose.Types.ObjectId.isValid(supplierId)) {
        queryOr.push({ _id: new mongoose.Types.ObjectId(supplierId) });
      }
      const userDoc = await User.findOne({ $or: queryOr }).lean();
      if (userDoc) {
        if (userDoc._id) idVariants.push(userDoc._id.toString());
        if (userDoc.partnerId) idVariants.push(userDoc.partnerId.toString());
        if (userDoc.supplierId) idVariants.push(userDoc.supplierId.toString());
        if (userDoc.restaurantId) idVariants.push(userDoc.restaurantId.toString());
      }
    } catch (_) {}

    const uniqueIds = Array.from(new Set(idVariants.filter(Boolean)));
    const objectIds = uniqueIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));

    const count = await Booking.countDocuments({
      $or: [
        { providerId: { $in: uniqueIds } },
        { restaurantId: { $in: uniqueIds } },
        { partnerId: { $in: uniqueIds } },
        { supplierId: { $in: uniqueIds } },
        { 'restaurant._id': { $in: [...uniqueIds, ...objectIds] } },
      ],
      status: { $in: ['COMPLETED', 'SERVICE_COMPLETED', 'DELIVERED', 'Delivered', 'completed', 'delivered'] },
      deliveryStatus: { $nin: ['CANCELLED', 'RESTAURANT_DECLINED', 'REJECTED', 'cancelled'] },
      riderStatus: { $nin: ['CANCELLED', 'DECLINED', 'REJECTED', 'cancelled'] },
      cancelledAt: { $exists: false },
    });

    if (!global._compCountCache) global._compCountCache = {};
    global._compCountCache[cacheKey] = { count, time: Date.now() };

    return res.status(200).json({
      success: true,
      supplierId,
      completedCount: count,
    });
  } catch (error) {
    console.error('Error fetching supplier completed orders count:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

const webUpdateStorePhoto = async (req, res) => {
  try {
    const supplierId = req.body?.supplierId || req.body?.storeId || req.body?.userId;
    if (!supplierId || !mongoose.Types.ObjectId.isValid(supplierId)) {
      return res.status(400).json({ success: false, message: 'Valid supplierId is required' });
    }
    const user = await User.findById(supplierId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }

    let fileUrl = '';
    if (req.files && req.files.photo && req.files.photo[0]) {
      fileUrl = `/uploads/${req.files.photo[0].filename}`;
    } else if (req.file) {
      fileUrl = `/uploads/${req.file.filename}`;
    } else if (req.body?.imageUrl) {
      fileUrl = String(req.body.imageUrl);
    }

    if (!fileUrl) {
      return res.status(400).json({ success: false, message: 'No image file provided' });
    }

    const slotIndexRaw = req.body?.slotIndex;
    const hasSlot = slotIndexRaw !== undefined && slotIndexRaw !== null && slotIndexRaw !== '';
    const slotIdx = hasSlot ? Math.max(0, Math.min(2, Number(slotIndexRaw))) : -1;

    if (slotIdx >= 0) {
      const existing = Array.isArray(user.storePhotos) ? [...user.storePhotos] : ['', '', ''];
      while (existing.length < 3) existing.push('');
      existing[slotIdx] = fileUrl;
      const cleaned = existing.filter(Boolean).slice(0, 3);
      user.storePhotos = cleaned;
      user.supplierPhotos = cleaned;
      user.photos = cleaned;
      if (slotIdx === 0 || !user.profilePicture) {
        user.profilePicture = fileUrl;
      }
      if (slotIdx === 0 || !user.coverImage) {
        user.coverImage = fileUrl;
      }
      user.markModified('storePhotos');
      user.markModified('supplierPhotos');
      user.markModified('photos');
    } else {
      user.profilePicture = fileUrl;
      user.coverImage = fileUrl;
      const existing = Array.isArray(user.storePhotos) ? [...user.storePhotos] : [];
      const nextPhotos = [fileUrl, ...existing.filter((p) => p && p !== fileUrl)].slice(0, 3);
      user.storePhotos = nextPhotos;
      user.supplierPhotos = nextPhotos;
      user.photos = nextPhotos;
      user.markModified('storePhotos');
      user.markModified('supplierPhotos');
      user.markModified('photos');
    }

    await user.save();
    invalidateRestaurantsCache();

    const socketIO = io || global.io;
    if (socketIO) {
      socketIO.emit('supplier_showcase_updated', {
        supplierId: user._id.toString(),
        profilePicture: user.profilePicture,
        coverImage: user.coverImage,
        storePhotos: user.storePhotos,
      });
      socketIO.emit('store_updated', {
        supplierId: user._id.toString(),
        profilePicture: user.profilePicture,
        coverImage: user.coverImage,
        storePhotos: user.storePhotos,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Store image saved and synced in real time.',
      imageUrl: fileUrl,
      profilePicture: user.profilePicture,
      coverImage: user.coverImage,
      storePhotos: user.storePhotos,
    });
  } catch (err) {
    console.error('[webUpdateStorePhoto ERROR]:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to save store image' });
  }
};

const webUpdateStoreLottie = async (req, res) => {
  try {
    const supplierId = req.body?.supplierId || req.body?.storeId || req.body?.userId;
    if (!supplierId || !mongoose.Types.ObjectId.isValid(supplierId)) {
      return res.status(400).json({ success: false, message: 'Valid supplierId is required' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please upload a .json or .lottie file' });
    }
    let lottieUrl = '';
    if (req.file.filename) {
      lottieUrl = `/uploads/${req.file.filename}`;
    } else if (req.file.buffer) {
      const ext = path.extname(req.file.originalname || '').toLowerCase() === '.lottie' ? '.lottie' : '.json';
      const filename = `store_lottie_${Date.now()}_${Math.random().toString(36).substring(7)}${ext}`;
      const uploadDir = path.join(__dirname, '../uploads');
      await fs.promises.mkdir(uploadDir, { recursive: true });
      await fs.promises.writeFile(path.join(uploadDir, filename), req.file.buffer);
      lottieUrl = `/uploads/${filename}`;
    }
    if (!lottieUrl) {
      return res.status(400).json({ success: false, message: 'Failed to store uploaded Lottie file' });
    }
    const newAnimation = {
      url: lottieUrl,
      rawJson: null,
      title: req.body?.title || req.file.originalname || 'Store Video Animation',
      isActive: true,
      fileSize: req.file.size || 0,
      updatedAt: new Date(),
    };
    await User.findByIdAndUpdate(supplierId, { $set: { supplierLottieAnimation: newAnimation } });
    try { invalidateRestaurantsCache(); } catch (_) {}

    const socketIO = io || global.io;
    if (socketIO) {
      socketIO.emit('supplier_showcase_updated', {
        supplierId: String(supplierId),
        supplierLottieAnimation: newAnimation,
      });
      socketIO.emit('store_updated', {
        supplierId: String(supplierId),
        supplierLottieAnimation: newAnimation,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Store Lottie JSON file uploaded and activated in real time!',
      supplierLottieAnimation: newAnimation,
    });
  } catch (err) {
    console.error('[webUpdateStoreLottie ERROR]:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to upload Lottie file' });
  }
};

const updateBatteryStatus = async (req, res) => {
  try {
    const targetId = String(req.user?._id || req.user?.id || req.body.riderId || '').trim();
    const batteryLevel = Number(req.body.batteryLevel);
    const isCharging = Boolean(req.body.isCharging);
    const hasActiveOrder = Boolean(req.body.hasActiveOrder);

    if (!targetId || !Number.isFinite(batteryLevel)) {
      return res.status(400).json({ success: false, message: 'riderId and batteryLevel are required.' });
    }

    const updateSet = {
      batteryLevel: Math.max(0, Math.min(100, Math.round(batteryLevel))),
      isCharging,
      batteryUpdatedAt: new Date(),
    };

    const isLowNotCharging = batteryLevel <= 20 && !isCharging;
    if (isLowNotCharging) {
      updateSet.isAvailable = false;
      updateSet.lowBatteryOffline = true;
      if (hasActiveOrder) {
        updateSet.offlineAfterTrip = true;
      } else {
        updateSet.isOnline = false;
        updateSet.rider_status = 'offline';
      }
    }

    const updated = await User.findByIdAndUpdate(targetId, { $set: updateSet }, { new: true }).select('isOnline isAvailable batteryLevel isCharging offlineAfterTrip');
    if (isLowNotCharging && _io && updated) {
      _io.to(`user_${targetId}`).emit('battery_low_offline', {
        batteryLevel: updateSet.batteryLevel,
        isCharging,
        hasActiveOrder,
        isOnline: updated.isOnline,
        isAvailable: updated.isAvailable,
      });
    }
    return res.status(200).json({ success: true, user: updated });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  setupProfile,
  getProfileById,
  updateProfile,
  uploadPhoto,
  uploadStorePhotos,
  uploadThreeStorePhotos,
  webUpdateStorePhoto,
  webUpdateStoreLottie,
  uploadStoreLottie,
  removeStoreLottie,
  getStoreShowcase,
  getSupplierCompletedOrdersCount,
  setSupplierPermanentLocation,
  updateStatus,
  updateSupplierLocation,
  getOnlineRestaurants,
  setIO,
  toggleSaveRestaurant,
  isRestaurantSaved,
  hideRestaurant,
  checkRestaurantAvailability,
  invalidateRestaurantsCache,
  updateBatteryStatus,
};

