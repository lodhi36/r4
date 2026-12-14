const express = require('express');
const { getSettings, updateSettings, getPublicSettings } = require('../controllers/settingsController');
const { protect, adminOnly } = require('../middleware/authMiddleware');
const AdminSettings = require('../models/AdminSettings');
const { upload, compressImage } = require('../middleware/uploadMiddleware');

const requireAdminOnWrite = (req, res, next) => {
  if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'DELETE') return next();
  return protect(req, res, () => adminOnly(req, res, next));
};

const router = express.Router();

const DEFAULT_SPLASH_SCREEN = {
  backgroundColor: '#000000',
  splashImage: '',
  brandNamePrimary: 'RIDE',
  brandNameSecondary: 'HUB',
  brandTagline: 'EXPRESS ECOSYSTEM',
  superAppText: 'MULTI-ROLE UNIFIED SUPER APP',
  durationSeconds: 3.5,
  customer: {
    title: 'Order & Book',
    subtitle: 'Food • Groceries • Rides',
    image: '',
  },
  supplier: {
    title: 'Sell & Grow',
    subtitle: 'Store & Merchant Portal',
    image: '',
  },
  delivery: {
    title: 'Deliver & Earn',
    subtitle: 'Fast Fleet & Daily Payouts',
    image: '',
  },
};

// GET /api/settings/rain & /api/settings/rain-mode (Public for mobile apps & admin)
const handleGetRainMode = async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({
        rainMode: {
          isActive: false,
          surgeFee: 10,
          title: 'Normal Weather',
          subtitle: 'Standard delivery operations in progress',
        },
      });
    }
    const rain = settings.rainMode || {
      isActive: false,
      surgeFee: 10,
      title: 'Normal Weather',
      subtitle: 'Standard delivery operations in progress',
    };
    res.json({ success: true, rainMode: rain, isRaining: Boolean(rain.isActive) });
  } catch (error) {
    res.status(200).json({
      success: true,
      rainMode: {
        isActive: false,
        surgeFee: 10,
        title: 'Normal Weather',
        subtitle: 'Standard delivery operations in progress',
      },
      isRaining: false,
    });
  }
};

router.get('/rain', handleGetRainMode);
router.get('/rain-mode', handleGetRainMode);

// POST & PUT /api/settings/rain & /api/settings/rain-mode (Toggle or update rain mode)
const handleUpdateRainMode = async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }
    const { isActive, surgeFee, title, subtitle } = req.body;
    if (!settings.rainMode) {
      settings.rainMode = {
        isActive: true,
        surgeFee: 10,
        title: 'Rainy Weather in your area',
        subtitle: 'Rider weather incentive active • Safe deliveries in progress',
      };
    }
    if (isActive !== undefined) settings.rainMode.isActive = Boolean(isActive);
    if (surgeFee !== undefined) settings.rainMode.surgeFee = Number(surgeFee);
    if (title !== undefined) settings.rainMode.title = title;
    if (subtitle !== undefined) settings.rainMode.subtitle = subtitle;

    await settings.save();

    // Broadcast live socket event so mobile devices react immediately
    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('rain_mode_updated', settings.rainMode);
      console.log('🌧️ [Socket Emit] rain_mode_updated:', settings.rainMode);
    }

    res.json({ success: true, message: 'Rain mode updated successfully', rainMode: settings.rainMode });
  } catch (error) {
    console.error('Error updating rain settings:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

router.post('/rain', handleUpdateRainMode);
router.put('/rain', handleUpdateRainMode);
router.post('/rain-mode', handleUpdateRainMode);
router.put('/rain-mode', handleUpdateRainMode);

// GET /api/settings/splash (Public for mobile app & admin preview)
router.get('/splash', async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({ splashScreen: DEFAULT_SPLASH_SCREEN });
    }
    const splash = (settings && settings.splashScreen) ? settings.splashScreen.toObject() : { ...DEFAULT_SPLASH_SCREEN };

    // If splashImage is empty in settings, check if ScreenMedia SPLASH_SCREEN has active media
    if (!splash.splashImage) {
      try {
        const ScreenMedia = require('../models/ScreenMedia');
        const screenDoc = await ScreenMedia.findOne({ screenId: 'SPLASH_SCREEN', isActive: true });
        if (screenDoc && (screenDoc.mediaUrl || screenDoc.lottieUrl || screenDoc.imageUrl)) {
          splash.splashImage = screenDoc.mediaUrl || screenDoc.lottieUrl || screenDoc.imageUrl;
        }
      } catch (_) { }
    }

    res.json({ success: true, splashScreen: splash, config: splash, data: splash });
  } catch (error) {
    res.status(200).json({ success: true, splashScreen: DEFAULT_SPLASH_SCREEN });
  }
});

// POST & PUT /api/settings/splash (Admin customization with full-screen image/animation upload)
const splashUpload = upload.fields([
  { name: 'splashImage', maxCount: 1 },
  { name: 'splashAnimation', maxCount: 1 },
  { name: 'animation', maxCount: 1 },
  { name: 'image', maxCount: 1 },
  { name: 'customerImage', maxCount: 1 },
  { name: 'supplierImage', maxCount: 1 },
  { name: 'deliveryImage', maxCount: 1 },
]);

router.all('/splash', requireAdminOnWrite, splashUpload, compressImage, async (req, res, next) => {
  if (req.method !== 'POST' && req.method !== 'PUT') return next();
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }

    const currentSplash = settings.splashScreen ? settings.splashScreen.toObject() : { ...DEFAULT_SPLASH_SCREEN };
    const b = req.body || {};

    const updatedSplash = {
      backgroundColor: b.backgroundColor || currentSplash.backgroundColor || '#0066FF',
      splashImage: b.splashImage || currentSplash.splashImage || '',
      brandNamePrimary: b.brandNamePrimary || currentSplash.brandNamePrimary || 'RIDE',
      brandNameSecondary: b.brandNameSecondary || currentSplash.brandNameSecondary || 'HUB',
      brandTagline: b.brandTagline || currentSplash.brandTagline || 'EXPRESS ECOSYSTEM',
      superAppText: b.superAppText || currentSplash.superAppText || 'MULTI-ROLE UNIFIED SUPER APP',
      durationSeconds: Number(b.durationSeconds) || currentSplash.durationSeconds || 2.8,
      customer: {
        title: b.customerTitle !== undefined ? b.customerTitle : (currentSplash.customer?.title || 'Order & Book'),
        subtitle: b.customerSubtitle !== undefined ? b.customerSubtitle : (currentSplash.customer?.subtitle || 'Food • Groceries • Rides'),
        image: currentSplash.customer?.image || '',
      },
      supplier: {
        title: b.supplierTitle !== undefined ? b.supplierTitle : (currentSplash.supplier?.title || 'Sell & Grow'),
        subtitle: b.supplierSubtitle !== undefined ? b.supplierSubtitle : (currentSplash.supplier?.subtitle || 'Store & Merchant Portal'),
        image: currentSplash.supplier?.image || '',
      },
      delivery: {
        title: b.deliveryTitle !== undefined ? b.deliveryTitle : (currentSplash.delivery?.title || 'Deliver & Earn'),
        subtitle: b.deliverySubtitle !== undefined ? b.deliverySubtitle : (currentSplash.delivery?.subtitle || 'Fast Fleet & Daily Payouts'),
        image: currentSplash.delivery?.image || '',
      },
    };

    // Process files if uploaded
    if (req.files) {
      if (req.files.splashAnimation && req.files.splashAnimation[0]) {
        updatedSplash.splashImage = `/uploads/${req.files.splashAnimation[0].filename}`;
      } else if (req.files.animation && req.files.animation[0]) {
        updatedSplash.splashImage = `/uploads/${req.files.animation[0].filename}`;
      } else if (req.files.splashImage && req.files.splashImage[0]) {
        updatedSplash.splashImage = `/uploads/${req.files.splashImage[0].filename}`;
      } else if (req.files.image && req.files.image[0]) {
        updatedSplash.splashImage = `/uploads/${req.files.image[0].filename}`;
      }
      if (req.files.customerImage && req.files.customerImage[0]) {
        updatedSplash.customer.image = `/uploads/${req.files.customerImage[0].filename}`;
      }
      if (req.files.supplierImage && req.files.supplierImage[0]) {
        updatedSplash.supplier.image = `/uploads/${req.files.supplierImage[0].filename}`;
      }
      if (req.files.deliveryImage && req.files.deliveryImage[0]) {
        updatedSplash.delivery.image = `/uploads/${req.files.deliveryImage[0].filename}`;
      }
    }

    // Direct image/animation URL overrides if provided
    if (b.animationUrl !== undefined && b.animationUrl.trim() !== '') updatedSplash.splashImage = b.animationUrl;
    if (b.splashImageUrl !== undefined && b.splashImageUrl.trim() !== '') updatedSplash.splashImage = b.splashImageUrl;
    if (b.customerImageUrl !== undefined && b.customerImageUrl.trim() !== '') updatedSplash.customer.image = b.customerImageUrl;
    if (b.supplierImageUrl !== undefined && b.supplierImageUrl.trim() !== '') updatedSplash.supplier.image = b.supplierImageUrl;
    if (b.deliveryImageUrl !== undefined && b.deliveryImageUrl.trim() !== '') updatedSplash.delivery.image = b.deliveryImageUrl;

    // Explicit remove flag or cleared field
    if (b.removeSplashImage === true || b.removeSplashImage === 'true' || b.removeSplashImage === '1' || b.splashImageUrl === '' || b.splashImage === '') {
      updatedSplash.splashImage = '';
    } else {
      // Preserve existing image permanently if no replacement was provided and not removing
      if (!updatedSplash.splashImage && currentSplash.splashImage) {
        updatedSplash.splashImage = currentSplash.splashImage;
      }
    }

    updatedSplash.updatedAt = new Date();
    settings.splashScreen = updatedSplash;
    await settings.save();

    // Two-way sync: Update ScreenMedia SPLASH_SCREEN document as well
    try {
      const ScreenMedia = require('../models/ScreenMedia');
      let screenDoc = await ScreenMedia.findOne({ screenId: 'SPLASH_SCREEN' });
      if (screenDoc) {
        screenDoc.imageUrl = updatedSplash.splashImage || '';
        screenDoc.mediaUrl = updatedSplash.splashImage || '';
        screenDoc.version = (screenDoc.version || 1) + 1;
        screenDoc.publishedAt = new Date();
        await screenDoc.save();
      }
    } catch (_) { }

    // Broadcast socket event
    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('splash_screen_updated', updatedSplash);
      io.emit('splash_updated', updatedSplash);
      io.emit('screen_media_updated', { screenId: 'SPLASH_SCREEN', mediaUrl: updatedSplash.splashImage });
      console.log('📡 [Socket Emit] splash_screen_updated with timestamp:', updatedSplash.updatedAt);
    }

    res.json({ success: true, message: 'Splash screen settings updated successfully', splashScreen: updatedSplash });
  } catch (error) {
    console.error('Error updating splash settings:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/settings/diamond-animation (Public for customer mobile app)
router.get(['/diamond-animation', '/diamond-lottie'], async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }
    const diamond = settings.diamondAnimation || {
      isActive: true,
      animationUrl: '',
      animationName: 'Default Shopping Animation',
      speed: 0.9,
    };
    res.json({ success: true, diamondAnimation: diamond });
  } catch (error) {
    res.status(200).json({
      success: true,
      diamondAnimation: {
        isActive: true,
        animationUrl: '',
        animationName: 'Default Shopping Animation',
        speed: 0.9,
      },
    });
  }
});

// POST /api/settings/diamond-animation (Admin control)
const lottieUpload = upload.single('lottieFile');
router.post(['/diamond-animation', '/diamond-lottie'], protect, adminOnly, lottieUpload, async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }
    const current = settings.diamondAnimation ? settings.diamondAnimation.toObject() : {};
    const b = req.body || {};

    let fileUrl = b.animationUrl || current.animationUrl || '';
    if (req.file) {
      fileUrl = `/uploads/${req.file.filename}`;
    }

    const updated = {
      isActive: b.isActive !== undefined ? Boolean(b.isActive === true || b.isActive === 'true') : (current.isActive !== undefined ? current.isActive : true),
      animationUrl: fileUrl,
      animationName: b.animationName || current.animationName || 'Custom Diamond Animation',
      speed: Number(b.speed) || current.speed || 0.9,
      updatedAt: new Date(),
    };

    settings.diamondAnimation = updated;
    await settings.save();

    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('diamond_animation_updated', updated);
    }

    res.json({ success: true, message: 'Diamond animation updated successfully', diamondAnimation: updated });
  } catch (error) {
    console.error('Error updating diamond animation:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/settings/fashion-demographics (Public for fashion screen & admin)
router.get('/fashion-demographics', async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }
    const fashion = settings.fashionImages || {
      men: '',
      women: '',
      kids: '',
      updatedAt: new Date(),
    };
    res.json({ success: true, fashionImages: fashion });
  } catch (error) {
    res.status(200).json({
      success: true,
      fashionImages: { men: '', women: '', kids: '', updatedAt: new Date() },
    });
  }
});

// POST & PUT /api/settings/fashion-demographics (Admin upload individual images)
const fashionUpload = upload.fields([
  { name: 'menImage', maxCount: 1 },
  { name: 'womenImage', maxCount: 1 },
  { name: 'kidsImage', maxCount: 1 },
  { name: 'image', maxCount: 1 },
]);

router.all('/fashion-demographics', requireAdminOnWrite, fashionUpload, compressImage, async (req, res, next) => {
  if (req.method !== 'POST' && req.method !== 'PUT') return next();
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }

    const current = settings.fashionImages ? settings.fashionImages.toObject() : { men: '', women: '', kids: '' };
    const b = req.body || {};

    const updated = {
      men: current.men || '',
      women: current.women || '',
      kids: current.kids || '',
      updatedAt: new Date(),
    };

    if (req.files) {
      if (req.files.menImage && req.files.menImage[0]) {
        updated.men = `/uploads/${req.files.menImage[0].filename}`;
      }
      if (req.files.womenImage && req.files.womenImage[0]) {
        updated.women = `/uploads/${req.files.womenImage[0].filename}`;
      }
      if (req.files.kidsImage && req.files.kidsImage[0]) {
        updated.kids = `/uploads/${req.files.kidsImage[0].filename}`;
      }
    }

    // Direct demographic target if uploaded with generic 'image' and 'target' = 'men'|'women'|'kids'
    if (b.target && req.files && req.files.image && req.files.image[0]) {
      const t = String(b.target).trim().toLowerCase();
      if (t === 'women' || t.includes('women') || t.includes('female')) {
        updated.women = `/uploads/${req.files.image[0].filename}`;
      } else if (t === 'men' || t.includes('male')) {
        updated.men = `/uploads/${req.files.image[0].filename}`;
      } else if (t.includes('kid') || t.includes('child')) {
        updated.kids = `/uploads/${req.files.image[0].filename}`;
      }
    }

    // Handle removal of specific demographic image
    if ((b.removeImage === true || b.removeImage === 'true') && b.target) {
      const t = String(b.target).trim().toLowerCase();
      if (t === 'women' || t.includes('women') || t.includes('female')) {
        updated.women = '';
      } else if (t === 'men' || t.includes('male')) {
        updated.men = '';
      } else if (t.includes('kid') || t.includes('child')) {
        updated.kids = '';
      }
    }

    if (b.menUrl !== undefined) updated.men = b.menUrl;
    if (b.womenUrl !== undefined) updated.women = b.womenUrl;
    if (b.kidsUrl !== undefined) updated.kids = b.kidsUrl;

    settings.fashionImages = updated;
    await settings.save();

    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('fashion_demographics_updated', updated);
      console.log('📡 [Socket Emit] fashion_demographics_updated');
    }

    res.json({
      success: true,
      message: 'Fashion demographic images updated successfully',
      fashionImages: updated,
    });
  } catch (error) {
    console.error('Error updating fashion demographic images:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/', protect, getSettings);
router.put('/', protect, updateSettings);
router.get('/public', protect, getPublicSettings);

// Role-Wise Global Text Color Control
router.get('/text-colors', async (req, res) => {
  try {
    const AdminSettings = require('../models/AdminSettings');
    const settings = await AdminSettings.findOne().select('roleTextColors').lean();
    return res.json({
      success: true,
      roleTextColors: settings?.roleTextColors || {
        supplier: '#0F172A',
        customer: '#0F172A',
        rider: '#0F172A',
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/text-colors', protect, adminOnly, async (req, res) => {
  try {
    const AdminSettings = require('../models/AdminSettings');
    const { role, color } = req.body;
    const normRole = String(role || '').toLowerCase();
    const mappedRole = ['rider', 'delivery', 'delivery_partner'].includes(normRole) ? 'rider' : normRole;
    if (!['supplier', 'customer', 'rider'].includes(mappedRole)) {
      return res.status(400).json({ success: false, message: 'role must be supplier, customer, or rider.' });
    }
    if (!/^#[0-9A-Fa-f]{6}$/.test(String(color || '').trim())) {
      return res.status(400).json({ success: false, message: 'Valid 6-digit hex color is required.' });
    }
    const updated = await AdminSettings.findOneAndUpdate(
      {},
      { $set: { [`roleTextColors.${mappedRole}`]: String(color).trim() } },
      { upsert: true, new: true }
    );
    const _io = req.app.get('io') || global.io;
    if (_io) {
      const payload = { role: mappedRole, color: String(color).trim(), roleTextColors: updated.roleTextColors };
      _io.emit('role_text_color_updated', payload);
    }
    return res.json({ success: true, roleTextColors: updated.roleTextColors });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

const DEFAULT_DELIVERY_VEHICLES = [
  {
    id: 'bike',
    name: 'Bike',
    subtitle: 'Petrol Motorcycle',
    type: 'PETROL_BIKE',
    icon: '🏍️',
    image: '',
    fuelType: 'Petrol',
    isActive: true,
    order: 1,
  },
  {
    id: 'ebike',
    name: 'E-Bike',
    subtitle: 'Electric Bike',
    type: 'ELECTRIC_BIKE',
    icon: '⚡',
    image: '',
    fuelType: 'Electric',
    isActive: true,
    order: 2,
  },
];

// GET /api/settings/delivery-vehicles (Public for delivery registration & mobile app)
router.get('/delivery-vehicles', async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({ deliveryVehicles: DEFAULT_DELIVERY_VEHICLES });
    } else if (!settings.deliveryVehicles || settings.deliveryVehicles.length === 0) {
      settings.deliveryVehicles = DEFAULT_DELIVERY_VEHICLES;
      await settings.save();
    }
    const vehicles = (settings.deliveryVehicles || DEFAULT_DELIVERY_VEHICLES)
      .filter((v) => v.isActive !== false)
      .sort((a, b) => (a.order || 0) - (b.order || 0));

    res.json({ success: true, vehicles, totalVehicles: vehicles.length });
  } catch (err) {
    console.error('Error fetching delivery vehicles:', err);
    res.json({ success: true, vehicles: DEFAULT_DELIVERY_VEHICLES, totalVehicles: DEFAULT_DELIVERY_VEHICLES.length });
  }
});

// POST & PUT /api/settings/delivery-vehicles (Admin configure fleet vehicle options)
router.post('/delivery-vehicles', async (req, res) => {
  try {
    let settings = await AdminSettings.findOne();
    if (!settings) {
      settings = await AdminSettings.create({});
    }
    const { vehicles } = req.body;
    if (Array.isArray(vehicles)) {
      settings.deliveryVehicles = vehicles;
      await settings.save();
    }
    res.json({ success: true, message: 'Delivery vehicles updated successfully', vehicles: settings.deliveryVehicles });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
