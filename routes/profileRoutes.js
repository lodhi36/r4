const express = require('express');
const {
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
  setSupplierPermanentLocation,
  updateStatus,
  updateSupplierLocation,
  getOnlineRestaurants,
  toggleSaveRestaurant,
  isRestaurantSaved,
  hideRestaurant,
  checkRestaurantAvailability,
  getSupplierCompletedOrdersCount,
  updateBatteryStatus,
} = require('../controllers/profileController');
const { protect, optionalProtect } = require('../middleware/authMiddleware');
const { upload, compressImage } = require('../middleware/uploadMiddleware');

const router = express.Router();

// Restaurant List & Database Check Endpoints
router.get('/restaurants/check', async (req, res) => {
  try {
    const User = require('../models/User');
    const MenuItem = require('../models/MenuItem');

    const users = await User.find({}).lean();
    const suppliers = users.filter(
      (u) => u.role === 'supplier' || u.role === 'seller_partner'
    );

    const detailedSuppliers = await Promise.all(
      suppliers.map(async (s) => {
        const itemCount = await MenuItem.countDocuments({ restaurantId: s._id });
        return {
          id: s._id,
          name: s.restaurantName || s.name || s.username || 'N/A',
          email: s.email,
          phone: s.phoneNumber || s.phone || 'N/A',
          role: s.role,
          restaurant_status: s.restaurant_status || (s.isOnline ? 'online' : 'offline'),
          location: s.location || 'N/A',
          profilePicture: s.profilePicture ? 'Uploaded' : 'None',
          photosCount: s.photos ? s.photos.length : 0,
          menuItemsCount: itemCount,
        };
      })
    );

    res.json({
      success: true,
      totalUsersCount: users.length,
      totalRegisteredRestaurants: suppliers.length,
      restaurants: detailedSuppliers,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/restaurants/online', getOnlineRestaurants);
router.get('/restaurants', getOnlineRestaurants);

// Restaurant / Partner Online/Offline Status Endpoint (Authenticated)
router.put('/status', protect, updateStatus);
router.post('/status', protect, updateStatus);

// Direct Store / Supplier Location Update Endpoint (Authenticated)
router.put('/supplier-location', protect, updateSupplierLocation);
router.post('/supplier-location', protect, updateSupplierLocation);

// Upload → Auto-compress image to ≤50KB → Setup profile
router.post(
  '/setup',
  protect,
  upload.fields([{ name: 'profilePicture', maxCount: 1 }]),
  compressImage,
  setupProfile
);

router.post('/save-restaurant', protect, toggleSaveRestaurant);
router.get('/is-saved/:restaurantId', optionalProtect, isRestaurantSaved);
router.post('/hide-restaurant', protect, hideRestaurant);

router.get('/completed-count/:supplierId', optionalProtect, getSupplierCompletedOrdersCount);
router.get('/restaurant-availability/:id', checkRestaurantAvailability);
router.get('/:id', optionalProtect, getProfileById);

// Update profile details - strictly authenticated & self-scoped
router.put('/:id', protect, updateProfile);
router.put('/', protect, updateProfile);

// Upload a single photo for profile image
router.post(
  '/upload-photo',
  protect,
  upload.fields([{ name: 'photo', maxCount: 1 }]),
  compressImage,
  uploadPhoto
);

// Upload up to 5 store/restaurant photos
router.post(
  '/upload-store-photos',
  protect,
  upload.array('photos', 5),
  compressImage,
  uploadStorePhotos
);

// SPEC PART 2: Permanent Supplier Store Location Endpoints
router.post('/supplier-permanent-location', protect, setSupplierPermanentLocation);
router.put('/supplier-permanent-location', protect, setSupplierPermanentLocation);

// SPEC PART 8: Upload exactly 3 Store Photos
router.post(
  '/upload-store-showcase-photos',
  protect,
  upload.array('photos', 3),
  compressImage,
  uploadThreeStorePhotos
);

// SPEC PART 9: Supplier Video / Lottie Animation Upload & Management
router.post(
  '/upload-store-lottie',
  protect,
  upload.single('lottieFile'),
  uploadStoreLottie
);
router.delete('/store-lottie', protect, removeStoreLottie);

// Web Supplier Store Photo Upload (persists to DB & broadcasts real-time update)
router.post(
  '/web-store-photo',
  upload.fields([{ name: 'photo', maxCount: 1 }]),
  compressImage,
  webUpdateStorePhoto
);

// Web Supplier Store Lottie JSON File Upload
router.post(
  '/web-store-lottie',
  upload.single('lottieFile'),
  webUpdateStoreLottie
);

// SPEC PART 10: Public/Customer Store Showcase Data
router.get('/store-showcase/:supplierId', getStoreShowcase);
router.post('/battery-status', protect, updateBatteryStatus);

module.exports = router;
