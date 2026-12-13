const mongoose = require('mongoose');
const MenuItem = require('../models/MenuItem');
const RestaurantCategory = require('../models/RestaurantCategory');
const User = require('../models/User');

const DEFAULT_CATEGORIES_BY_TYPE = {
  RESTAURANT: ['Starters', 'Main Course', 'Breads', 'Beverages', 'Desserts'],
  BEAUTY: ['Hair Care', 'Skin Care', 'Facial & Cleanup', 'Makeup', 'Spa & Wellness'],
  GROCERY: ['Daily Essentials', 'Atta, Rice & Dals', 'Dairy & Eggs', 'Snacks & Beverages', 'Personal Care'],
  VEGETABLES: ['Fresh Vegetables', 'Green Leafy', 'Potatoes & Onions', 'Exotic Veggies', 'Seasonal Veg'],
  FRUITS: ['Fresh Fruits', 'Seasonal Fruits', 'Exotic Fruits', 'Citrus & Berries', 'Cut Fruits & Combos'],
  NAMKEEN: ['Sev & Bhujia', 'Mixture & Farsan', 'Chips & Wafers', 'Roasted Snacks', 'Mathri & Khakhra'],
  OIL_FOOD: ['Cooking Oil & Ghee', 'Mustard & Refined Oil', 'Flours & Grains', 'Spices & Masalas', 'Packaged Staples'],
  STATIONERY: ['Notebooks & Registers', 'Pens, Pencils & Art', 'Office Supplies', 'Files & Folders', 'School Essentials'],
  FASHION: ['Men', 'Women', 'Kids', 'Accessories', 'Footwear'],
  TOYS: ['Action Figures', 'Board Games', 'Educational Toys', 'Soft Toys', 'Outdoor & Sports'],
  BAKERY: ['Cakes & Pastries', 'Cookies & Biscuits', 'Breads & Buns', 'Sweets & Mithai', 'Snacks & Beverages'],
  ELECTRONICS: ['Mobile Accessories', 'Audio & Headphones', 'Cables & Chargers', 'Gadgets', 'Repairs'],
  SERVICES: ['Deep Cleaning', 'Kitchen & Bathroom', 'Home Repairs', 'Sanitization', 'Express Service'],
  PHARMACY: ['Medicines', 'First Aid', 'Personal Hygiene', 'Baby Care', 'Vitamins & Supplements'],
  OTHER: ['General Items', 'Featured', 'Best Sellers', 'New Arrivals'],
};

// @desc    Get custom categories for a supplier / restaurant
// @route   GET /api/menu/categories/:restaurantId
// @access  Public / Private
const getCategories = async (req, res) => {
  try {
    let restaurantId =
      req.params.restaurantId || req.query.restaurantId || (req.user ? (req.user._id || req.user.id) : null);

    // If caller is an authenticated supplier/merchant, strictly isolate to their own store
    if (req.user && ['supplier', 'seller_partner', 'restaurant', 'provider'].includes((req.user.role || '').toLowerCase())) {
      restaurantId = String(req.user._id || req.user.id);
    }

    if (!restaurantId || restaurantId === 'undefined' || restaurantId === 'null') {
      return res.json({ success: true, count: 0, categories: [] });
    }

    let partnerType = 'RESTAURANT';
    if (mongoose.Types.ObjectId.isValid(restaurantId)) {
      const targetUser = await User.findById(restaurantId);
      if (targetUser) {
        const bt = (targetUser.business_type || targetUser.businessType || '').toLowerCase().trim();
        const rawCat = `${targetUser.partnerType || ''} ${targetUser.businessCategoryName || ''} ${targetUser.categoryName || ''} ${bt}`.toLowerCase();
        
        if (bt === 'beauty' || rawCat.includes('beauty') || rawCat.includes('salon') || rawCat.includes('cosmetic') || rawCat.includes('spa')) {
          partnerType = 'BEAUTY';
        } else if (bt === 'grocery' || rawCat.includes('grocery') || rawCat.includes('kirana') || rawCat.includes('mart') || rawCat.includes('supermarket')) {
          partnerType = 'GROCERY';
        } else if (bt === 'vegetables' || (rawCat.includes('veg') && !rawCat.includes('fruit')) || rawCat.includes('sabji')) {
          partnerType = 'VEGETABLES';
        } else if (bt === 'fruits' || rawCat.includes('fruit') || rawCat.includes('fal')) {
          partnerType = 'FRUITS';
        } else if (bt === 'namkeen' || rawCat.includes('namkeen') || rawCat.includes('snack')) {
          partnerType = 'NAMKEEN';
        } else if (bt === 'oil_food' || rawCat.includes('oil') || rawCat.includes('food product')) {
          partnerType = 'OIL_FOOD';
        } else if (bt === 'stationery' || rawCat.includes('stationery') || rawCat.includes('stationary') || rawCat.includes('book') || rawCat.includes('pen') || rawCat.includes('office')) {
          partnerType = 'STATIONERY';
        } else if (bt === 'fashion' || rawCat.includes('fashion') || rawCat.includes('cloth') || rawCat.includes('garment') || rawCat.includes('apparel')) {
          partnerType = 'FASHION';
        } else if (rawCat.includes('toy') || rawCat.includes('game') || rawCat.includes('kids') || rawCat.includes('baby')) {
          partnerType = 'TOYS';
        } else if (rawCat.includes('bakery') || rawCat.includes('cake') || rawCat.includes('sweet') || rawCat.includes('mithai')) {
          partnerType = 'BAKERY';
        } else if (rawCat.includes('electr') || rawCat.includes('gadget') || rawCat.includes('appliances')) {
          partnerType = 'ELECTRONICS';
        } else if (rawCat.includes('clean') || rawCat.includes('service')) {
          partnerType = 'SERVICES';
        } else if (rawCat.includes('pharm') || rawCat.includes('medic')) {
          partnerType = 'PHARMACY';
        } else if (bt === 'restaurant' || rawCat.includes('food') || rawCat.includes('restaurant') || rawCat.includes('cafe') || rawCat.includes('kitchen')) {
          partnerType = 'RESTAURANT';
        } else if (targetUser.partnerType) {
          partnerType = targetUser.partnerType.toUpperCase();
        } else {
          partnerType = 'OTHER';
        }
      }
    }

    let categories = await RestaurantCategory.find({ restaurantId }).sort({ createdAt: 1 });

    // If no custom categories exist yet, populate sensible defaults for this supplier's category
    if (categories.length === 0) {
      const defaults = DEFAULT_CATEGORIES_BY_TYPE[partnerType] || DEFAULT_CATEGORIES_BY_TYPE.OTHER;
      const defaultDocs = defaults.map((catName) => ({
        restaurantId,
        name: catName,
      }));
      try {
        categories = await RestaurantCategory.insertMany(defaultDocs);
      } catch (e) {
        categories = await RestaurantCategory.find({ restaurantId });
      }
    }

    // Include any distinct categories that exist on MenuItems for this supplier
    try {
      const itemCats = await MenuItem.distinct('category', { restaurantId });
      const existingNames = new Set(categories.map((c) => (c.name || '').toLowerCase()));
      for (const ic of itemCats) {
        if (ic && typeof ic === 'string' && ic.trim() && !existingNames.has(ic.trim().toLowerCase())) {
          try {
            const addedCat = await RestaurantCategory.create({ restaurantId, name: ic.trim() });
            categories.push(addedCat);
            existingNames.add(ic.trim().toLowerCase());
          } catch (e) {}
        }
      }
    } catch (e) {}

    res.json({ success: true, count: categories.length, categories });
  } catch (error) {
    console.error('[GET CATEGORIES ERROR]', error);
    res.json({ success: true, count: 0, categories: [] });
  }
};

// @desc    Add new category for a supplier / restaurant
// @route   POST /api/menu/categories
// @access  Private / Supplier / Restaurant
const addCategory = async (req, res) => {
  try {
    const restaurantId = req.user ? (req.user._id || req.user.id) : null;
    const { name } = req.body;

    if (!restaurantId || !name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Authenticated Supplier ID and Category Name are required.' });
    }

    const cleanName = name.trim();

    // Check if category already exists for this supplier (case-insensitive)
    const existing = await RestaurantCategory.findOne({
      restaurantId,
      name: { $regex: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
    });
    if (existing) {
      return res.status(200).json({ success: true, category: existing, message: 'Category already exists.' });
    }

    const newCat = new RestaurantCategory({
      restaurantId,
      name: cleanName,
    });

    await newCat.save();
    console.log(`[CATEGORY ADD] Created category "${cleanName}" for supplier ${restaurantId}`);

    const io = req.app.get('io');
    if (io) {
      io.emit('MENU_CATEGORY_UPDATED', { restaurantId, category: newCat, action: 'add' });
      io.emit('MENU_UPDATED', { restaurantId, action: 'category_add', category: newCat });
      io.emit('RESTAURANT_UPDATED', { restaurantId, action: 'category_add' });
    }

    res.status(201).json({ success: true, category: newCat, message: 'Category created successfully' });
  } catch (error) {
    console.error('[ADD CATEGORY ERROR]', error);
    res.status(500).json({ success: false, message: 'Failed to create category: ' + error.message });
  }
};

// @desc    Delete category
// @route   DELETE /api/menu/categories/:id
// @access  Private
const deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const cat = await RestaurantCategory.findById(id);

    if (!cat) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    // Strict ownership verification: Only owner supplier or admin can delete category
    if (req.user && cat.restaurantId && cat.restaurantId.toString() !== String(req.user._id || req.user.id) && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Unauthorized: You do not own this category' });
    }

    await RestaurantCategory.findByIdAndDelete(id);

    const io = req.app.get('io');
    if (io && cat) {
      io.emit('MENU_CATEGORY_UPDATED', { restaurantId: cat.restaurantId, categoryId: id, action: 'delete' });
      io.emit('MENU_UPDATED', { restaurantId: cat.restaurantId, action: 'category_delete' });
    }

    res.json({ success: true, message: 'Category deleted' });
  } catch (error) {
    console.error('[DELETE CATEGORY ERROR]', error);
    res.status(500).json({ success: false, message: 'Failed to delete category' });
  }
};

// @desc    Get all menu / catalog items for a supplier / restaurant
// @route   GET /api/menu/:restaurantId
// @access  Public / Private
const getMenuItems = async (req, res) => {
  try {
    const callerRole = (req.user?.role || '').toLowerCase();
    let restaurantId = req.params.restaurantId || req.query.restaurantId;

    // Strict supplier isolation: If caller is authenticated as a supplier/restaurant, always enforce their own store
    if (req.user && ['supplier', 'restaurant', 'seller_partner'].includes(callerRole)) {
      restaurantId = String(req.user._id || req.user.id);
    } else if (!restaurantId && req.user) {
      restaurantId = String(req.user._id || req.user.id);
    }

    if (!restaurantId || restaurantId === 'undefined' || restaurantId === 'null') {
      return res.json({ success: true, count: 0, items: [] });
    }

    const isCustomerReq = req.query.forCustomer === 'true' || req.query.role === 'customer' || (req.user && req.user.role === 'customer');

    // Authoritative Restaurant Online Status check
    let isStoreOnline = true;
    if (restaurantId) {
      let storeUser = null;
      if (mongoose.Types.ObjectId.isValid(restaurantId)) {
        storeUser = await User.findById(restaurantId).lean();
      }
      if (!storeUser) {
        storeUser = await User.findOne({
          $or: [
            { supplierId: restaurantId },
            { partnerId: restaurantId },
            { phoneNumber: restaurantId },
          ]
        }).lean();
      }
      if (storeUser) {
        isStoreOnline = Boolean(storeUser.restaurant_status === 'online' || storeUser.isOnline === true);
      }
    }

    const filter = { restaurantId };
    if (isCustomerReq) {
      filter.isAvailable = { $ne: false };
    }
    if (req.query.demographic && req.query.demographic !== 'ALL' && req.query.demographic !== 'All') {
      const demoParam = req.query.demographic.trim().toLowerCase();
      const demoMatches = [req.query.demographic];
      if (demoParam === 'male' || demoParam === 'men') {
        demoMatches.push('Male', 'male', 'Men', 'men');
      } else if (demoParam === 'female' || demoParam === 'women') {
        demoMatches.push('Female', 'female', 'Women', 'women');
      } else if (demoParam === 'kids' || demoParam === 'kid') {
        demoMatches.push('Kids', 'kids', 'Children', 'children', 'Boys', 'Girls', 'Baby');
      }
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { demographic: { $in: demoMatches } },
          { demographic: 'All' },
          { demographic: 'Unisex' },
          { demographic: { $exists: false } },
          { demographic: '' },
          { demographic: null },
        ]
      });
    }
    if (req.query.subcategory && req.query.subcategory !== 'All' && req.query.subcategory !== 'all') {
      const subTerm = req.query.subcategory.trim();
      const subRegex = new RegExp(subTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { subcategory: subRegex },
          { category: subRegex },
          { name: subRegex },
          { description: subRegex },
        ]
      });
    }
    if (req.query.category && req.query.category !== 'All' && req.query.category !== 'all') {
      filter.category = { $regex: new RegExp(req.query.category.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') };
    }

    const items = await MenuItem.find(filter).sort({ createdAt: -1 });
    res.json({
      success: true,
      count: items.length,
      items,
      isRestaurantOnline: isStoreOnline,
      restaurant_status: isStoreOnline ? 'online' : 'offline',
      message: isStoreOnline ? undefined : 'Restaurant is currently offline/closed. Browsing menu only.'
    });
  } catch (error) {
    console.error('[GET MENU ERROR]', error);
    res.json({ success: true, count: 0, items: [] });
  }
};

// @desc    Add new catalog / menu item
// @route   POST /api/menu
// @access  Private / Supplier / Restaurant
const addMenuItem = async (req, res) => {
  try {
    let restaurantId;
    if (req.user && req.user.role === 'admin') {
      restaurantId = req.body.restaurantId || req.user._id || req.user.id;
    } else if (req.user) {
      restaurantId = req.user._id || req.user.id;
    } else {
      return res.status(401).json({ success: false, message: 'Unauthorized: Authentication required.' });
    }
    const {
      name, price, discountPrice, mrp, category, subCategory, description,
      image, isVeg, isAvailable, isRefundable, refundPolicy, demographic,
      brand, rating, reviewsCount, size, sizes, stockQuantity, status,
      productJson, productJsonUrl, videoUrl, categorySchemaType,
      unitWeight, unitPriceLabel, freshnessType, storageTip,
      color, colors, fabricMaterial, fitPattern,
      ageGroup, material, batteryRequired, safetyNote,
      dietaryType, servingSize, prepTimeMinutes, spiceLevel,
      packSize, packType, expiryDate,
      skinHairType, netVolume, variantShade, keyIngredients,
    } = req.body;

    if (!restaurantId || !name || price === undefined) {
      return res.status(400).json({ success: false, message: 'Supplier ID, item name, and price are required.' });
    }

    const cleanCategory = category && category.trim() ? category.trim() : 'Main Course';

    // Verify supplier has permission for this category
    if (req.user && req.user.role !== 'admin') {
      const supplierUser = await User.findById(restaurantId).lean();
      if (supplierUser) {
        const catLower = cleanCategory.toLowerCase().trim();
        const storeTypeStr = `${supplierUser.partnerType || ''} ${supplierUser.businessCategoryName || ''} ${supplierUser.categoryName || ''} ${supplierUser.business_type || supplierUser.businessType || ''}`.toLowerCase();

        // 1. Check if category already exists in this supplier's RestaurantCategory collection
        const storeCats = await RestaurantCategory.find({ restaurantId }).select('name').lean();
        const storeCatNames = storeCats.map((c) => (c.name || '').toLowerCase().trim());
        const isExistingStoreCat = storeCatNames.some((sc) => sc === catLower || sc.includes(catLower) || catLower.includes(sc));

        // 2. Build list of allowed domain keywords based on store business type
        let isAllowed = isExistingStoreCat;

        // Universal generic categories valid for any store
        const universalCategories = [
          'general', 'general items', 'other', 'others', 'all', 'featured',
          'new arrivals', 'best sellers', 'popular', 'sale', 'offers',
          'trending', 'combos', 'special', 'special items', 'main course', 'starters'
        ];
        if (universalCategories.includes(catLower)) {
          isAllowed = true;
        }

        // Fashion & Clothing Store validation (all apparel, footwear, accessories, demographic segments)
        if (
          storeTypeStr.includes('fashion') ||
          storeTypeStr.includes('cloth') ||
          storeTypeStr.includes('garment') ||
          storeTypeStr.includes('apparel')
        ) {
          const fashionKeywords = [
            'fashion', 'cloth', 'apparel', 'garment', 'wear', 'textile',
            'men', 'man', 'women', 'woman', 'kids', 'kid', 'boy', 'girl', 'baby',
            'shirt', 't-shirt', 'tshirt', 'pant', 'jean', 'jeans', 'trouser',
            'saree', 'sari', 'kurti', 'kurta', 'dress', 'top', 'bottom',
            'suit', 'lehenga', 'ethnic', 'western', 'casual', 'formal',
            'winter', 'summer', 'jacket', 'hoodie', 'sweater', 'blazer', 'coat',
            'shoes', 'footwear', 'sneaker', 'sandal', 'slipper', 'heels', 'boots',
            'accessory', 'accessories', 'belt', 'wallet', 'cap', 'hat', 'watch',
            'jewel', 'dupatta', 'shawl', 'innerwear', 'nightwear', 'activewear'
          ];
          if (fashionKeywords.some((fk) => catLower.includes(fk) || fk.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Food & Restaurant Store validation
        if (
          storeTypeStr.includes('restaurant') ||
          storeTypeStr.includes('food') ||
          storeTypeStr.includes('cafe') ||
          storeTypeStr.includes('kitchen')
        ) {
          const foodKeywords = [
            'food', 'restaurant', 'starter', 'main course', 'bread', 'rice',
            'dal', 'curry', 'tandoor', 'chinese', 'south indian', 'north indian',
            'fast food', 'snack', 'pizza', 'burger', 'sandwich', 'beverage',
            'drink', 'juice', 'shake', 'dessert', 'ice cream', 'sweet', 'biryani',
            'roll', 'soup', 'salad', 'thali', 'platter', 'veg', 'non-veg', 'nonveg'
          ];
          if (foodKeywords.some((fk) => catLower.includes(fk) || fk.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Grocery & Supermarket Store validation
        if (
          storeTypeStr.includes('grocery') ||
          storeTypeStr.includes('kirana') ||
          storeTypeStr.includes('mart') ||
          storeTypeStr.includes('supermarket') ||
          storeTypeStr.includes('veg') ||
          storeTypeStr.includes('fruit')
        ) {
          const groceryKeywords = [
            'grocery', 'kirana', 'vegetable', 'vegtabl', 'sabji', 'fruit', 'dairy', 'milk', 'paneer',
            'butter', 'bread', 'bakery', 'snack', 'biscuit', 'namkeen', 'chips',
            'dal', 'pulse', 'rice', 'flour', 'atta', 'oil', 'ghee', 'masala',
            'spice', 'sugar', 'tea', 'coffee', 'dry fruit', 'packaged', 'staple',
            'cleaning', 'household', 'personal care', 'daily essentials'
          ];
          if (groceryKeywords.some((gk) => catLower.includes(gk) || gk.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Toys & Games Store validation
        if (storeTypeStr.includes('toy') || storeTypeStr.includes('game') || storeTypeStr.includes('kids')) {
          const toyKeywords = [
            'toy', 'toys', 'game', 'games', 'kids', 'baby', 'puzzle', 'doll',
            'action figure', 'board game', 'soft toy', 'plush', 'educational', 'remote'
          ];
          if (toyKeywords.some((tk) => catLower.includes(tk) || tk.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Beauty & Personal Care Store validation
        if (storeTypeStr.includes('beauty') || storeTypeStr.includes('cosmetic') || storeTypeStr.includes('skin')) {
          const beautyKeywords = [
            'beauty', 'cosmetic', 'skincare', 'skin care', 'haircare', 'hair care',
            'makeup', 'grooming', 'personal care', 'serum', 'cream', 'lipstick', 'fragrance'
          ];
          if (beautyKeywords.some((bk) => catLower.includes(bk) || bk.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Pharmacy Store validation
        if (storeTypeStr.includes('pharm') || storeTypeStr.includes('medic') || storeTypeStr.includes('chemist')) {
          const pharmacyKeywords = [
            'pharmacy', 'medicine', 'tablet', 'capsule', 'syrup', 'first aid',
            'health', 'wellness', 'ayurvedic', 'supplement', 'vitamin', 'care', 'baby care'
          ];
          if (pharmacyKeywords.some((pk) => catLower.includes(pk) || pk.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Electronics Store validation
        if (storeTypeStr.includes('electr') || storeTypeStr.includes('gadget') || storeTypeStr.includes('mobile')) {
          const electronicsKeywords = [
            'electronics', 'mobile', 'phone', 'laptop', 'audio', 'headphone',
            'earphone', 'cable', 'charger', 'gadget', 'accessory', 'accessories', 'repair'
          ];
          if (electronicsKeywords.some((ek) => catLower.includes(ek) || ek.includes(catLower))) {
            isAllowed = true;
          }
        }

        // Default categories for partnerType
        const defaults = DEFAULT_CATEGORIES_BY_TYPE[supplierUser.partnerType?.toUpperCase()] || [];
        if (defaults.some((d) => d.toLowerCase() === catLower || catLower.includes(d.toLowerCase()))) {
          isAllowed = true;
        }

        // Direct matching against registered categories
        let allowedLabels = [];
        if (supplierUser.categoryName) allowedLabels.push(supplierUser.categoryName);
        if (supplierUser.businessCategoryName) allowedLabels.push(supplierUser.businessCategoryName);
        if (supplierUser.partnerType) allowedLabels.push(supplierUser.partnerType);
        if (Array.isArray(supplierUser.categories)) {
          supplierUser.categories.forEach((c) => {
            const n = typeof c === 'string' ? c : c?.name;
            if (n) allowedLabels.push(n);
          });
        }
        if (allowedLabels.some((al) => catLower.includes(al.toLowerCase()) || al.toLowerCase().includes(catLower))) {
          isAllowed = true;
        }

        if (!isAllowed) {
          return res.status(400).json({
            success: false,
            message: `Category "${cleanCategory}" is outside your approved store category (${allowedLabels.join(', ') || 'Registered Category'}).`,
          });
        }
      }
    }

    // Auto-ensure the category exists in RestaurantCategory so it immediately appears in top categories list!
    try {
      const existingCat = await RestaurantCategory.findOne({
        restaurantId,
        name: { $regex: new RegExp(`^${cleanCategory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      });
      if (!existingCat) {
        const autoCat = await RestaurantCategory.create({
          restaurantId,
          name: cleanCategory,
        });
        const io = req.app.get('io');
        if (io) {
          io.emit('MENU_CATEGORY_UPDATED', { restaurantId, category: autoCat, action: 'add' });
        }
      }
    } catch (catErr) {
      console.log('[AUTO CATEGORY NOTICE]', catErr.message);
    }

    const allowedDemographics = ['Men', 'Women', 'Boys', 'Girls', 'Kids', 'Unisex', 'All', ''];
    const isFashionSchema =
      String(categorySchemaType || '').toLowerCase() === 'fashion' ||
      cleanCategory.toLowerCase().includes('fashion') ||
      cleanCategory.toLowerCase().includes('cloth');
    const resolvedDemographic = isFashionSchema
      ? (allowedDemographics.includes(demographic) ? demographic : 'Unisex')
      : (demographic && allowedDemographics.includes(demographic) && demographic !== 'All' ? demographic : '');

    const newItem = new MenuItem({
      restaurantId,
      name: name.trim(),
      price: Number(price),
      discountPrice: discountPrice !== undefined && discountPrice !== '' && discountPrice !== null ? Number(discountPrice) : null,
      mrp: mrp !== undefined && mrp !== '' ? Number(mrp) : undefined,
      category: cleanCategory,
      subCategory: subCategory ? String(subCategory).trim() : '',
      categorySchemaType: categorySchemaType ? String(categorySchemaType).trim() : '',
      demographic: resolvedDemographic,
      brand: brand ? String(brand).trim() : '',
      size: size ? String(size).trim() : '',
      sizes: Array.isArray(sizes) ? sizes.map((s) => String(s).trim()).filter(Boolean) : (size ? [String(size).trim()] : []),
      colors: Array.isArray(colors) ? colors.map((c) => String(c).trim()).filter(Boolean) : (color ? [String(color).trim()] : []),
      color: color ? String(color).trim() : '',
      fabricMaterial: fabricMaterial ? String(fabricMaterial).trim() : '',
      fitPattern: fitPattern ? String(fitPattern).trim() : '',
      unitWeight: unitWeight ? String(unitWeight).trim() : '',
      unitPriceLabel: unitPriceLabel ? String(unitPriceLabel).trim() : '',
      freshnessType: freshnessType ? String(freshnessType).trim() : '',
      storageTip: storageTip ? String(storageTip).trim() : '',
      ageGroup: ageGroup ? String(ageGroup).trim() : '',
      material: material ? String(material).trim() : '',
      batteryRequired: Boolean(batteryRequired),
      safetyNote: safetyNote ? String(safetyNote).trim() : '',
      dietaryType: ['Pure Veg', 'Non-Veg', 'Egg', ''].includes(dietaryType) ? dietaryType : '',
      servingSize: servingSize ? String(servingSize).trim() : '',
      prepTimeMinutes: prepTimeMinutes !== undefined && prepTimeMinutes !== '' && prepTimeMinutes !== null ? Number(prepTimeMinutes) : null,
      spiceLevel: spiceLevel ? String(spiceLevel).trim() : '',
      packSize: packSize ? String(packSize).trim() : '',
      packType: packType ? String(packType).trim() : '',
      expiryDate: expiryDate ? String(expiryDate).trim() : '',
      skinHairType: skinHairType ? String(skinHairType).trim() : '',
      netVolume: netVolume ? String(netVolume).trim() : '',
      variantShade: variantShade ? String(variantShade).trim() : '',
      keyIngredients: keyIngredients ? String(keyIngredients).trim() : '',
      stockQuantity: stockQuantity !== undefined && stockQuantity !== '' ? Number(stockQuantity) : 50,
      status: status || 'Active',
      productJson: productJson || undefined,
      productJsonUrl: productJsonUrl ? String(productJsonUrl).trim() : '',
      videoUrl: videoUrl ? String(videoUrl).trim() : '',
      rating: rating !== undefined ? Number(rating) : 4.3,
      reviewsCount: reviewsCount !== undefined ? Number(reviewsCount) : 24,
      description: description ? description.trim() : '',
      image: image || '',
      isVeg: dietaryType ? dietaryType === 'Pure Veg' : (isVeg !== undefined ? isVeg : true),
      isAvailable: isAvailable !== undefined ? isAvailable : true,
      isRefundable: Boolean(isRefundable),
      refundPolicy: refundPolicy ? refundPolicy.trim() : '',
    });

    await newItem.save();
    console.log(`[MENU ADD] Created item "${newItem.name}" in category "${cleanCategory}" for restaurant ${restaurantId}`);

    const io = req.app.get('io');
    if (io) {
      io.emit('MENU_ITEM_CREATED', { restaurantId, item: newItem });
      io.emit('menu_item_added', { restaurantId, item: newItem });
      io.emit('MENU_UPDATED', { restaurantId, action: 'item_add', item: newItem });
      io.emit('RESTAURANT_UPDATED', { restaurantId, action: 'item_add' });
    }

    res.status(201).json({ success: true, item: newItem, message: 'Menu item added successfully' });
  } catch (error) {
    console.error('[ADD MENU ERROR]', error);
    res.status(500).json({ success: false, message: 'Failed to add menu item: ' + error.message });
  }
};

// @desc    Update menu item
// @route   PUT /api/menu/:id
// @access  Private
const updateMenuItem = async (req, res) => {
  try {
    const { id } = req.params;
    const item = await MenuItem.findById(id);

    if (!item) {
      return res.status(404).json({ success: false, message: 'Menu item not found' });
    }

    // Ownership check: Non-admin can only update their own items
    if (req.user && req.user.role !== 'admin') {
      const callerId = String(req.user._id || req.user.id);
      if (item.restaurantId && item.restaurantId.toString() !== callerId) {
        return res.status(403).json({ success: false, message: 'Unauthorized: You do not own this menu item.' });
      }
    }

    const wasAvailable = item.isAvailable;
    const fieldsToUpdate = [
      'name', 'price', 'discountPrice', 'mrp', 'category', 'subCategory', 'categorySchemaType',
      'demographic', 'brand', 'rating', 'reviewsCount', 'description', 'image', 'size', 'sizes',
      'colors', 'color', 'fabricMaterial', 'fitPattern', 'unitWeight', 'unitPriceLabel',
      'freshnessType', 'storageTip', 'ageGroup', 'material', 'batteryRequired', 'safetyNote',
      'dietaryType', 'servingSize', 'prepTimeMinutes', 'spiceLevel', 'packSize', 'packType',
      'expiryDate', 'skinHairType', 'netVolume', 'variantShade', 'keyIngredients', 'videoUrl',
      'stockQuantity', 'status', 'productJson', 'productJsonUrl', 'isVeg', 'isAvailable',
      'isRefundable', 'refundPolicy',
    ];
    fieldsToUpdate.forEach((field) => {
      if (req.body[field] !== undefined) {
        item[field] = req.body[field];
      }
    });
    if (req.body.dietaryType) {
      item.isVeg = req.body.dietaryType === 'Pure Veg';
    }

    await item.save();

    const io = req.app.get('io');
    if (io) {
      io.emit('MENU_ITEM_UPDATED', { restaurantId: item.restaurantId, item });
      if (req.body.isAvailable !== undefined && wasAvailable !== item.isAvailable) {
        io.emit('MENU_ITEM_AVAILABILITY_UPDATED', {
          restaurantId: item.restaurantId,
          itemId: item._id,
          isAvailable: item.isAvailable,
        });
      }
    }

    res.json({ success: true, item, message: 'Menu item updated' });
  } catch (error) {
    console.error('[UPDATE MENU ERROR]', error);
    res.status(500).json({ success: false, message: 'Failed to update menu item' });
  }
};

// @desc    Delete menu item
// @route   DELETE /api/menu/:id
// @access  Private
const deleteMenuItem = async (req, res) => {
  try {
    const { id } = req.params;
    const item = await MenuItem.findById(id);

    if (!item) {
      return res.status(404).json({ success: false, message: 'Menu item not found' });
    }

    // Ownership check: Non-admin can only delete their own items
    if (req.user && req.user.role !== 'admin') {
      const callerId = String(req.user._id || req.user.id);
      if (item.restaurantId && item.restaurantId.toString() !== callerId) {
        return res.status(403).json({ success: false, message: 'Unauthorized: You do not own this menu item.' });
      }
    }

    await MenuItem.findByIdAndDelete(id);

    const io = req.app.get('io');
    if (io) {
      io.emit('MENU_ITEM_DELETED', { restaurantId: item.restaurantId, itemId: id });
    }

    res.json({ success: true, message: 'Menu item deleted successfully' });
  } catch (error) {
    console.error('[DELETE MENU ERROR]', error);
    res.status(500).json({ success: false, message: 'Failed to delete menu item' });
  }
};

// @desc    Get real-time meal completion suggestions for a restaurant's cart
// @route   GET /api/menu/suggestions/:restaurantId
// @access  Public
const getSuggestions = async (req, res) => {
  try {
    const { restaurantId } = req.params;
    const { excludeItemIds } = req.query;

    if (!restaurantId || restaurantId === 'undefined' || restaurantId === 'null') {
      return res.json({ success: true, count: 0, suggestions: [] });
    }

    // Only include real items that are in-stock / available
    const filter = {
      restaurantId,
      isAvailable: true,
    };

    // Exclude items already present in the customer's cart
    if (excludeItemIds) {
      const excludeList = excludeItemIds.split(',').map((s) => s.trim()).filter(Boolean);
      if (excludeList.length > 0) {
        filter._id = { $nin: excludeList };
      }
    }

    // Fetch real menu items directly from MongoDB
    const items = await MenuItem.find(filter).lean();

    // Prioritize complementary meal additions (beverages, starters, breads, desserts, sides)
    const complementaryKeywords = [
      'beverage',
      'drink',
      'shake',
      'juice',
      'coffee',
      'tea',
      'starter',
      'bread',
      'roti',
      'naan',
      'dessert',
      'sweet',
      'side',
      'fries',
      'soup',
      'manchurian',
      'garlic bread',
    ];

    const sorted = items.sort((a, b) => {
      const aText = `${a.category || ''} ${a.name || ''}`.toLowerCase();
      const bText = `${b.category || ''} ${b.name || ''}`.toLowerCase();
      const aComp = complementaryKeywords.some((k) => aText.includes(k));
      const bComp = complementaryKeywords.some((k) => bText.includes(k));
      if (aComp && !bComp) return -1;
      if (!aComp && bComp) return 1;
      return 0;
    });

    res.json({ success: true, count: sorted.length, suggestions: sorted });
  } catch (error) {
    console.error('[GET SUGGESTIONS ERROR]', error);
    res.status(500).json({ success: false, message: 'Failed to fetch cart suggestions' });
  }
};

// @desc    Validate menu item availability & latest price before adding to cart
// @route   POST /api/menu/validate-item
// @access  Public
const validateMenuItem = async (req, res) => {
  try {
    const { restaurantId, itemId } = req.body;

    if (!restaurantId || !itemId) {
      return res.status(400).json({
        success: false,
        isAvailable: false,
        message: 'restaurantId and itemId are required.',
      });
    }

    const item = await MenuItem.findOne({
      _id: itemId,
      restaurantId,
    });

    if (!item) {
      return res.status(404).json({
        success: false,
        isAvailable: false,
        message: 'This item is no longer available in this restaurant.',
      });
    }

    if (item.isAvailable === false) {
      return res.status(200).json({
        success: false,
        isAvailable: false,
        message: 'This item is currently unavailable.',
      });
    }

    return res.status(200).json({
      success: true,
      isAvailable: true,
      item: {
        _id: item._id,
        restaurantId: item.restaurantId,
        name: item.name,
        price: item.price,
        category: item.category,
        description: item.description,
        image: item.image,
        isVeg: item.isVeg,
        isAvailable: item.isAvailable,
      },
    });
  } catch (error) {
    console.error('[VALIDATE ITEM ERROR]', error);
    res.status(500).json({ success: false, isAvailable: false, message: 'Failed to validate item' });
  }
};


// ── SPEC REQ 3: UPLOAD PRODUCT JSON LINKED TO SPECIFIC PRODUCT ──
const fs = require('fs');
const path = require('path');

const uploadProductJson = async (req, res) => {
  try {
    const { productId, rawJson, title } = req.body;
    let product = null;

    if (productId && mongoose.Types.ObjectId.isValid(productId)) {
      product = await MenuItem.findById(productId);
      if (!product) {
        return res.status(404).json({ success: false, message: 'Product not found.' });
      }

      // Check ownership
      if (req.user && req.user.role !== 'admin') {
        const callerId = String(req.user._id || req.user.id);
        if (product.restaurantId && product.restaurantId.toString() !== callerId) {
          return res.status(403).json({ success: false, message: 'Unauthorized: You do not own this product.' });
        }
      }
    }

    let jsonContent = '';
    let fileSize = 0;

    if (req.file) {
      const filePath = req.file.path || path.join(__dirname, '../uploads', req.file.filename);
      jsonContent = fs.readFileSync(filePath, 'utf8');
      fileSize = req.file.size;
    } else if (rawJson) {
      jsonContent = typeof rawJson === 'string' ? rawJson : JSON.stringify(rawJson);
      fileSize = Buffer.byteLength(jsonContent, 'utf8');
    } else {
      return res.status(400).json({ success: false, message: 'Please provide a Product JSON file or content.' });
    }

    // Security check: Reject any executable script injections
    if (jsonContent.includes('<script') || jsonContent.includes('javascript:') || jsonContent.includes('eval(')) {
      return res.status(400).json({ success: false, message: 'Executable script injections are strictly prohibited.' });
    }

    // Verify valid JSON structure
    let parsed;
    try {
      parsed = JSON.parse(jsonContent);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('JSON root must be an object.');
      }
    } catch (parseErr) {
      return res.status(400).json({ success: false, message: `Invalid JSON format: ${parseErr.message}` });
    }

    // Write to uploads if from rawJson
    let finalUrl = '';
    let filename = '';
    if (req.file) {
      filename = req.file.filename;
      finalUrl = `/uploads/${filename}`;
    } else {
      filename = `product_json_${Date.now()}_${Math.random().toString(36).substring(7)}.json`;
      const uploadPath = path.join(__dirname, '../uploads', filename);
      fs.writeFileSync(uploadPath, jsonContent, 'utf8');
      finalUrl = `/uploads/${filename}`;
    }

    const jsonMetadata = {
      url: finalUrl,
      filename,
      fileSize,
      title: title || 'Product Motion JSON',
      uploadedAt: new Date(),
    };

    // If product exists, link it directly
    if (product) {
      product.productJson = jsonMetadata;
      product.productJsonUrl = finalUrl;
      product.markModified('productJson');
      await product.save();
    }

    return res.json({
      success: true,
      message: 'Product JSON validated and linked successfully.',
      productJson: jsonMetadata,
      productJsonUrl: finalUrl,
      productId: product ? product._id : null,
    });
  } catch (err) {
    console.error('[PRODUCT JSON UPLOAD ERROR]:', err);
    res.status(500).json({ success: false, message: err.message || 'Error processing product JSON' });
  }
};

const deleteProductJson = async (req, res) => {
  try {
    const { id } = req.params;
    const product = await MenuItem.findById(id);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    // Check ownership
    if (req.user && req.user.role !== 'admin') {
      const callerId = String(req.user._id || req.user.id);
      if (product.restaurantId && product.restaurantId.toString() !== callerId) {
        return res.status(403).json({ success: false, message: 'Unauthorized: You do not own this product.' });
      }
    }

    product.productJson = null;
    product.productJsonUrl = '';
    product.markModified('productJson');
    await product.save();

    return res.json({ success: true, message: 'Product JSON unlinked and deleted successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  getCategories,
  addCategory,
  deleteCategory,
  getMenuItems,
  addMenuItem,
  updateMenuItem,
  deleteMenuItem,
  getSuggestions,
  validateMenuItem,
  uploadProductJson,
  deleteProductJson,
};

