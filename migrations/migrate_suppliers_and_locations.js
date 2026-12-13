const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');

const env = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8');
const m = env.match(/MONGO_URI=(.+)/);

if (!m) {
  console.error('MONGO_URI not found in .env');
  process.exit(1);
}

const isKnownDummyCoord = (lat, lon) => {
  if (!lat || !lon) return true;
  if (lat === 0 && lon === 0) return true;
  if (Math.abs(lat - 23.2505) < 0.0001 && Math.abs(lon - 77.4065) < 0.0001) return true;
  return false;
};

mongoose.connect(m[1].trim()).then(async () => {
  console.log('Connected to MongoDB Atlas for safe migration...');
  const User = mongoose.model('User', new mongoose.Schema({}, { strict: false }));

  const suppliers = await User.find({
    $or: [
      { role: { $in: ['supplier', 'restaurant', 'store', 'partner'] } },
      { partnerType: { $exists: true, $ne: '' } },
      { restaurantName: { $exists: true, $ne: '' } },
    ]
  });

  console.log(`Found ${suppliers.length} existing supplier records to inspect.`);
  let migratedCount = 0;
  let preservedCount = 0;

  for (const s of suppliers) {
    let modified = false;
    const existingLat = s.latitude || s.businessLatitude || (s.locationCoords && s.locationCoords.latitude);
    const existingLon = s.longitude || s.businessLongitude || (s.locationCoords && s.locationCoords.longitude);

    // 1. Permanent Store Location Migration
    if (!s.permanentStoreLocation || !s.permanentStoreLocation.isConfirmed) {
      if (existingLat && existingLon && !isKnownDummyCoord(existingLat, existingLon)) {
        s.permanentStoreLocation = {
          latitude: Number(existingLat),
          longitude: Number(existingLon),
          formattedAddress: s.businessAddress || s.address || s.businessLocation || '',
          accuracy: 5.0,
          confirmedAt: s.updatedAt || s.createdAt || new Date(),
          isConfirmed: true,
        };
        modified = true;
        migratedCount++;
      } else {
        // Unconfirmed or missing location — leave as null, never set dummy coordinates!
        s.permanentStoreLocation = {
          latitude: null,
          longitude: null,
          formattedAddress: s.businessAddress || s.address || '',
          accuracy: null,
          confirmedAt: null,
          isConfirmed: false,
        };
        modified = true;
      }
    } else {
      preservedCount++;
    }

    // 2. Store Photos Migration (Ensure max 3 photos preserved)
    if (!s.storePhotos || s.storePhotos.length === 0) {
      if (Array.isArray(s.supplierPhotos) && s.supplierPhotos.length > 0) {
        s.storePhotos = s.supplierPhotos.filter(p => typeof p === 'string' && p.trim() && !p.startsWith('data:image')).slice(0, 3);
        modified = true;
      }
    }

    // 3. Supplier Lottie Animation Field Setup
    if (!s.supplierLottieAnimation) {
      s.supplierLottieAnimation = {
        url: '',
        rawJson: null,
        title: 'Store Video Animation',
        isActive: true,
        fileSize: 0,
        updatedAt: null,
      };
      modified = true;
    }

    if (modified) {
      await User.updateOne({ _id: s._id }, {
        $set: {
          permanentStoreLocation: s.permanentStoreLocation,
          storePhotos: s.storePhotos || [],
          supplierLottieAnimation: s.supplierLottieAnimation,
        }
      });
    }
  }

  console.log(`Migration complete! Migrated: ${migratedCount}, Preserved: ${preservedCount}`);
  process.exit(0);
}).catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
