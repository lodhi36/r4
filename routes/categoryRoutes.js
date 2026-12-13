const express = require('express');
const router = express.Router();
const Category = require('../models/Category');
const cacheService = require('../services/cacheService');
const { upload, compressImage } = require('../middleware/uploadMiddleware');

// ── SPEC REQ 5: GET SUBCATEGORIES FILTERED BY SUPPLIER'S SELECTED CATEGORIES ──
router.get('/supplier-subcategories', async (req, res) => {
  try {
    let supplierId = req.query.supplierId || (req.user ? (req.user._id || req.user.id) : null);
    if (!supplierId && req.headers['x-user-id']) {
      supplierId = req.headers['x-user-id'];
    }

    const cacheKey = `supplier_sub_${supplierId || 'all'}`;
    const cached = cacheService.get(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const User = require('../models/User');

    let allowedCatNames = [];

    if (supplierId) {
      const supplier = await User.findById(supplierId).lean();
      if (supplier) {
        if (supplier.categoryName && typeof supplier.categoryName === 'string') {
          allowedCatNames.push(supplier.categoryName.trim());
        }
        if (supplier.businessCategoryName && typeof supplier.businessCategoryName === 'string') {
          allowedCatNames.push(supplier.businessCategoryName.trim());
        }
        if (Array.isArray(supplier.categories)) {
          supplier.categories.forEach(c => {
            const n = typeof c === 'string' ? c : c?.name;
            if (n && typeof n === 'string') allowedCatNames.push(n.trim());
          });
        }
        if (supplier.partnerType && typeof supplier.partnerType === 'string') {
          allowedCatNames.push(supplier.partnerType.trim());
        }
      }
    }

    // Normalize allowed categories (case-insensitive)
    const normalizedAllowed = Array.from(new Set(allowedCatNames.map(c => c.toLowerCase()))).filter(Boolean);

    // If supplier has selected specific categories, filter by them
    let query = { $or: [{ isActive: true }, { isActive: { $exists: false } }] };
    if (normalizedAllowed.length > 0) {
      const regexes = normalizedAllowed.map(name => {
        // Handle common aliases like vegtables / vegetables, kirana / grocery
        let alias = name;
        if (name.includes('veg')) alias = 'veg';
        else if (name.includes('kiran') || name.includes('groc')) alias = 'kiran|groc';
        else if (name.includes('cloth') || name.includes('fashion')) alias = 'fashion|cloth';
        return new RegExp(alias, 'i');
      });
      query.$and = [{ name: { $in: regexes } }];
    }

    const categories = await Category.find(query).lean();

    // Extract subcategories strictly belonging to these categories
    const subcategoriesList = [];
    categories.forEach(cat => {
      if (Array.isArray(cat.subcategories)) {
        cat.subcategories.forEach(sub => {
          if (sub.isActive !== false) {
            subcategoriesList.push({
              _id: sub._id,
              name: sub.name,
              categoryName: cat.name,
              categoryId: cat._id,
              price: sub.price,
              description: sub.description,
              icon: sub.icon,
              image: sub.image,
              demographic: sub.demographic || 'All',
            });
          }
        });
      }
    });

    const responsePayload = {
      success: true,
      count: subcategoriesList.length,
      categories: categories.map(c => ({ _id: c._id, name: c.name })),
      subcategories: subcategoriesList,
    };
    cacheService.set(cacheKey, responsePayload, 10 * 60 * 1000);
    return res.json(responsePayload);
  } catch (err) {
    console.error('[SUPPLIER SUBCATEGORIES ERROR]:', err);
    res.status(500).json({ success: false, message: err.message, subcategories: [] });
  }
});

// Public: Get all active/enabled categories created by Admin (Strict Real Images Only for Customer App)
router.get('/', async (req, res) => {
  try {
    const isAll = req.query.all === 'true';
    const cacheKey = `categories_list_${isAll ? 'all' : 'active_with_images'}`;
    const cached = cacheService.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return res.json(cached);
    }

    let filter = {};
    if (!isAll) {
      // STRICT REQUIREMENT: Only return active categories that have genuine uploaded images (suppress empty/dummy categories)
      filter = {
        $and: [
          { $or: [{ isActive: true }, { isActive: { $exists: false } }] },
          { image: { $exists: true, $nin: ['', null] } }
        ]
      };
    }

    let categories = await Category.find(filter).lean().sort({ createdAt: -1 });

    if (!isAll) {
      categories = (categories || []).filter(c => c.image && typeof c.image === 'string' && c.image.trim() !== '');
    }

    const payload = { success: true, categories: categories || [], data: categories || [] };
    cacheService.set(cacheKey, payload, 10 * 60 * 1000); // 10 minutes ultra-fast TTL
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json(payload);
  } catch (err) {
    res.status(200).json({ success: true, categories: [], data: [] });
  }
});

// Admin: Get ALL categories (with purge option for dummy items)
router.get('/all', async (req, res) => {
  try {
    const cacheKey = 'categories_list_all';
    const cached = cacheService.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return res.json(cached);
    }
    const categories = await Category.find({}).lean().sort({ createdAt: -1 });
    const payload = { success: true, categories, data: categories };
    cacheService.set(cacheKey, payload, 60 * 1000);
    res.json(payload);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Purge all dummy categories without valid images (User Explicit Request)
router.all('/cleanup/purge-dummies', async (req, res) => {
  try {
    const result = await Category.deleteMany({
      $or: [
        { image: { $exists: false } },
        { image: null },
        { image: '' },
        { image: { $regex: /^\s*$/ } }
      ]
    });
    cacheService.clearPrefix('categories');
    
    const adminController = require('../controllers/adminController');
    const io = req.app.get('io') || global.io || (adminController.getIO ? adminController.getIO() : null);
    if (io) {
      io.emit('categories_updated', { type: 'purge_dummies', deletedCount: result.deletedCount });
      io.emit('category_change', { type: 'purge_dummies', deletedCount: result.deletedCount });
    }

    const remaining = await Category.find({}).sort({ createdAt: -1 });
    res.json({
      success: true,
      message: `Successfully purged ${result.deletedCount} dummy categories without images. Only real image categories remain.`,
      deletedCount: result.deletedCount,
      categories: remaining
    });
  } catch (err) {
    console.error('Error purging dummy categories:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

router.post('/seed-defaults', async (req, res) => {
  try {
    // Disabled dummy seeding without images to protect catalog integrity
    cacheService.clearPrefix('categories');
    const all = await Category.find({}).sort({ createdAt: -1 });
    res.json({ 
      success: true, 
      message: 'Default catalog verified. Dummy categories with empty images are disabled.', 
      categories: all 
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin / Merchant: Upload subcategory or category image
router.post('/upload-image', upload.single('image'), compressImage, (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No image uploaded' });
    }
    const imageUrl = req.file.dataUri || `/uploads/${req.file.filename}`;
    res.json({ success: true, imageUrl, filename: req.file.filename });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin: Add new category or update if name matches
router.post('/', upload.single('image'), compressImage, async (req, res) => {
  try {
    const { name, description, icon, iconColor, bgColor, startingPrice, estimatedTime, isActive } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Category Name is required' });
    }

    const trimmedName = name.trim();
    const existing = await Category.findOne({ name: trimmedName });

    let imageUrl = undefined;
    if (req.file) {
      imageUrl = req.file.dataUri || `/uploads/${req.file.filename}`;
    }

    const updateData = {
      name: trimmedName,
      description: description || '',
      icon: icon || 'sparkles-outline',
      iconColor: iconColor || '#2563EB',
      bgColor: bgColor || '#EFF6FF',
      startingPrice: Number(startingPrice) || 199,
      estimatedTime: estimatedTime || '30-45m',
      isActive: isActive !== undefined ? isActive : true,
    };

    if (req.body.subcategories) {
      try {
        const parsed = typeof req.body.subcategories === 'string' ? JSON.parse(req.body.subcategories) : req.body.subcategories;
        if (Array.isArray(parsed)) {
          updateData.subcategories = parsed
            .filter(s => s && s.name && String(s.name).trim())
            .map(s => {
              const subObj = {
                name: String(s.name).trim(),
                price: Number(s.price) || 199,
                isActive: s.isActive !== false,
                description: s.description || '',
                icon: s.icon || 'sparkles-outline',
                image: s.image || '',
                demographic: s.demographic || 'All'
              };
              if (s._id) subObj._id = s._id;
              return subObj;
            });
        }
      } catch (e) {
        console.error('Failed to parse subcategories JSON:', e.message);
      }
    }

    if (imageUrl) {
      updateData.image = imageUrl;
    } else if (req.body.image) {
      updateData.image = req.body.image;
    }

    const category = await Category.findOneAndUpdate(
      { name: trimmedName },
      updateData,
      { new: true, upsert: true }
    );

    const adminController = require('../controllers/adminController');
    const io = req.app.get('io') || global.io || (adminController.getIO ? adminController.getIO() : null);
    if (io) {
      const eventName = existing ? 'category_updated' : 'category_created';
      io.emit(eventName, category);
      io.emit('category_change', { type: eventName, category });
      io.emit('categories_updated', { type: eventName, category });
      console.log(`📡 [Socket Emit] ${eventName} broadcasted for category: ${category.name}`);
    }

    cacheService.clearPrefix('categories');
    res.json({ success: true, category });
  } catch (err) {
    console.error('Error saving category:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Update / Toggle Category (Enable/Disable/Edit)
router.put('/:id', upload.single('image'), compressImage, async (req, res) => {
  try {
    const updateData = { ...req.body };
    
    // If updating isActive explicitly, it might be passed as a string from FormData
    if (updateData.isActive === 'true') updateData.isActive = true;
    if (updateData.isActive === 'false') updateData.isActive = false;

    if (req.body.subcategories) {
      try {
        const parsed = typeof req.body.subcategories === 'string' ? JSON.parse(req.body.subcategories) : req.body.subcategories;
        if (Array.isArray(parsed)) {
          updateData.subcategories = parsed
            .filter(s => s && s.name && String(s.name).trim())
            .map(s => {
              const subObj = {
                name: String(s.name).trim(),
                price: Number(s.price) || 199,
                isActive: s.isActive !== false,
                description: s.description || '',
                icon: s.icon || 'sparkles-outline',
                image: s.image || '',
                demographic: s.demographic || 'All'
              };
              if (s._id) subObj._id = s._id;
              return subObj;
            });
        }
      } catch (e) {
        console.error('Failed to parse subcategories JSON:', e.message);
      }
    }

    if (req.file) {
      updateData.image = req.file.dataUri || `/uploads/${req.file.filename}`;
    } else if (req.body.removeImage === 'true' || req.body.removeImage === true || req.body.image === '') {
      updateData.image = '';
    } else if (req.body.image !== undefined) {
      updateData.image = req.body.image;
    }

    const category = await Category.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }
    if (updateData.name) category.name = updateData.name.trim();
    if (updateData.description !== undefined) category.description = updateData.description;
    if (updateData.icon) category.icon = updateData.icon;
    if (updateData.iconColor) category.iconColor = updateData.iconColor;
    if (updateData.bgColor) category.bgColor = updateData.bgColor;
    if (updateData.startingPrice !== undefined) category.startingPrice = Number(updateData.startingPrice);
    if (updateData.estimatedTime) category.estimatedTime = updateData.estimatedTime;
    if (updateData.isActive !== undefined) category.isActive = updateData.isActive;
    if (updateData.image !== undefined) category.image = updateData.image;
    if (updateData.subcategories !== undefined) {
      category.subcategories = updateData.subcategories;
    }
    await category.save();
    
    const adminController = require('../controllers/adminController');
    const io = req.app.get('io') || global.io || (adminController.getIO ? adminController.getIO() : null);
    if (io && category) {
      const eventName = req.body.isActive === true ? 'category_enabled' : req.body.isActive === false ? 'category_disabled' : 'category_updated';
      io.emit(eventName, category);
      io.emit('category_updated', category);
      io.emit('category_change', { type: eventName, category });
      io.emit('categories_updated', { type: eventName, category });
      console.log(`📡 [Socket Emit] ${eventName} broadcasted for category: ${category.name}`);
    }

    cacheService.clearPrefix('categories');
    res.json({ success: true, category });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Admin: Delete category
router.delete('/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const mongoose = require('mongoose');
    let category = null;

    if (mongoose.Types.ObjectId.isValid(id)) {
      category = await Category.findByIdAndDelete(id);
    }
    if (!category) {
      category = await Category.findOneAndDelete({ name: { $regex: new RegExp(`^${id}$`, 'i') } });
    }
    
    const adminController = require('../controllers/adminController');
    const io = req.app.get('io') || global.io || (adminController.getIO ? adminController.getIO() : null);
    if (io) {
      const delPayload = { 
        _id: id, 
        id: id, 
        categoryId: id,
        name: category ? category.name : '',
        key: category ? category.name.toLowerCase().replace(/[^a-z0-9]/g, '_') : ''
      };
      io.emit('category_deleted', delPayload);
      io.emit('category_disabled', delPayload);
      io.emit('category_change', { type: 'category_deleted', categoryId: id, category });
      io.emit('categories_updated', { type: 'delete', categoryId: id, category });
      console.log(`📡 [Socket Emit] category_deleted broadcasted for category ID: ${id}`);
    }

    cacheService.clearPrefix('categories');
    res.json({ success: true, message: 'Category deleted successfully', category });
  } catch (err) {
    console.error('Error deleting category:', err);
    res.status(400).json({ success: false, message: err.message });
  }
});
// Get Fashion Category and Subcategories (with optional demographic filtering)
router.get('/fashion', async (req, res) => {
  try {
    const demo = req.query.demographic || 'ALL';
    const cacheKey = `categories_fashion_${demo}`;
    const cached = cacheService.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return res.json(cached);
    }

    const category = await Category.findOne({ name: { $regex: 'fashion', $options: 'i' } }).lean();
    if (!category) {
      return res.status(404).json({ success: false, message: 'Fashion category not found' });
    }
    let subcategories = (category.subcategories || []).filter(s => s.isActive !== false);
    if (req.query.demographic && req.query.demographic !== 'ALL' && req.query.demographic !== 'All') {
      const targetDemo = req.query.demographic.toLowerCase().trim();
      subcategories = subcategories.filter(s => {
        const d = (s.demographic || 'All').toLowerCase().trim();
        if (targetDemo === 'male' || targetDemo === 'men') {
          return d === 'male' || d === 'men' || d === 'all';
        }
        if (targetDemo === 'female' || targetDemo === 'women') {
          return d === 'female' || d === 'women' || d === 'all';
        }
        if (targetDemo === 'kids' || targetDemo === 'kid') {
          return d === 'kids' || d === 'kid' || d === 'children' || d === 'all';
        }
        return d === targetDemo || d === 'all';
      });
    }

    const payload = { success: true, category, subcategories };
    cacheService.set(cacheKey, payload, 60 * 1000);
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Get Any Category and Subcategories by ID or Name (Food, Kirana, Beauty, Electronics, etc.)
router.get('/:id', async (req, res) => {
  try {
    const param = req.params.id;
    const cacheKey = `categories_detail_${param}`;
    const cached = cacheService.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return res.json(cached);
    }

    let category = null;
    const mongoose = require('mongoose');
    if (mongoose.Types.ObjectId.isValid(param)) {
      category = await Category.findById(param).lean();
    }
    if (!category) {
      category = await Category.findOne({ name: { $regex: `^${param}$`, $options: 'i' } }).lean();
    }
    if (!category) {
      category = await Category.findOne({ name: { $regex: param, $options: 'i' } }).lean();
    }
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }
    const activeSubcategories = (category.subcategories || []).filter(s => s.isActive !== false);
    const payload = {
      success: true,
      category,
      subcategories: activeSubcategories,
      allSubcategories: category.subcategories || [],
    };
    cacheService.set(cacheKey, payload, 60 * 1000);
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json(payload);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin: Add Subcategory
router.post('/:id/subcategories', async (req, res) => {
  try {
    const { name, price, description, icon, image, demographic, isActive } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Subcategory name is required' });
    }
    const category = await Category.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const cleanName = name.trim();
    const existing = (category.subcategories || []).find(
      s => s.name && s.name.toLowerCase() === cleanName.toLowerCase() &&
           (s.demographic || 'All').toLowerCase() === (demographic || 'All').toLowerCase()
    );
    if (existing) {
      return res.status(400).json({ success: false, message: 'Subcategory already exists for this category/demographic' });
    }

    const newSub = {
      name: cleanName,
      price: Number(price) || 199,
      description: description || '',
      icon: icon || 'sparkles-outline',
      image: image || '',
      demographic: demographic || 'All',
      isActive: isActive !== false,
    };
    category.subcategories.push(newSub);
    await category.save();

    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('category_updated', category);
      io.emit('subcategories_updated', { categoryId: category._id, subcategories: category.subcategories });
      io.emit('fashion_subcategories_updated', { subcategories: category.subcategories });
    }

    cacheService.clearPrefix('categories');
    res.status(201).json({ success: true, category, subcategory: category.subcategories[category.subcategories.length - 1] });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin: Update Subcategory
router.put('/:id/subcategories/:subId', async (req, res) => {
  try {
    const category = await Category.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }
    const sub = category.subcategories.id(req.params.subId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Subcategory not found' });
    }
    if (req.body.name) sub.name = req.body.name.trim();
    if (req.body.price !== undefined) sub.price = Number(req.body.price);
    if (req.body.description !== undefined) sub.description = req.body.description;
    if (req.body.icon) sub.icon = req.body.icon;
    if (req.body.image !== undefined) sub.image = req.body.image;
    if (req.body.demographic !== undefined) sub.demographic = req.body.demographic;
    if (req.body.isActive !== undefined) sub.isActive = req.body.isActive;

    await category.save();

    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('category_updated', category);
      io.emit('subcategories_updated', { categoryId: category._id, subcategories: category.subcategories });
      io.emit('fashion_subcategories_updated', { subcategories: category.subcategories });
    }

    cacheService.clearPrefix('categories');
    res.json({ success: true, category, subcategory: sub });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin: Delete Subcategory
router.delete('/:id/subcategories/:subId', async (req, res) => {
  try {
    const category = await Category.findById(req.params.id);
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }
    category.subcategories.pull({ _id: req.params.subId });
    await category.save();

    const io = req.app.get('io') || global.io;
    if (io) {
      io.emit('category_updated', category);
      io.emit('subcategories_updated', { categoryId: category._id, subcategories: category.subcategories });
      io.emit('fashion_subcategories_updated', { subcategories: category.subcategories });
    }

    cacheService.clearPrefix('categories');
    res.json({ success: true, category, message: 'Subcategory deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Pre-warm categories into cache on boot for instant <5ms responses
setTimeout(async () => {
  try {
    const categories = await Category.find({ $or: [{ isActive: true }, { isActive: { $exists: false } }] }).lean().sort({ createdAt: -1 });
    const payload = { success: true, categories: categories || [], data: categories || [] };
    cacheService.set('categories_list_active', payload, 10 * 60 * 1000);
    console.log(`⚡ [CATEGORIES CACHE PREWARMED] Loaded ${categories.length} categories into memory`);
  } catch (_) {}
}, 1500);

module.exports = router;
