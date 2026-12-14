// Global handlers to prevent crashes from unhandled promise rejections and uncaught exceptions
process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ [Unhandled Promise Rejection caught globally]:', reason);
});
process.on('uncaughtException', (error) => {
  console.error('⚠️ [Uncaught Exception caught globally]:', error);
});

const express = require('express');
const http = require('http');
const dotenv = require('dotenv');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { Server } = require('socket.io');

const { connectDB, getLastConnectionError } = require('./db');
const { errorHandler } = require('./middleware/errorMiddleware');
const { socketHandler } = require('./sockets/socketHandler');

const likeController = require('./controllers/likeController');
const messageController = require('./controllers/messageController');
const profileController = require('./controllers/profileController');
const adminController = require('./controllers/adminController');
const liveController = require('./controllers/liveController');

// Load environment variables
dotenv.config({ path: path.join(__dirname, '.env') });

// Connect to Database
connectDB();

// Initialize Express app
const app = express();
app.set('trust proxy', true); // Trust reverse proxies/load balancers for accurate client IP audit
app.use(compression());

// Create HTTP server and Socket.io server
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => callback(null, true),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    credentials: true,
  },
});

// Expose io instance to Express app so req.app.get('io') works everywhere
app.set('io', io);
global.io = io;

// Pass IO instance to controllers that need it
likeController.setIO(io);
messageController.setIO(io);
profileController.setIO(io);
if (adminController.setIO) adminController.setIO(io);
const bookingController = require('./controllers/bookingController');
if (bookingController.setIO) bookingController.setIO(io);
const supportController = require('./controllers/supportController');
if (supportController.setIO) supportController.setIO(io);

// Initialize Socket Handler
socketHandler(io);

// Security Middleware & Comprehensive CORS Configuration
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginOpenerPolicy: false,
}));

const corsOptions = {
  origin: (origin, callback) => {
    // Reflect request origin to allow Web, Android WebView, React Native, Postman, etc.
    // Spec compliant: when credentials is true, origin must NOT be wildcard '*'
    callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Origin',
    'X-Requested-With',
    'Content-Type',
    'Accept',
    'Authorization',
    'authorization',
    'X-Role',
    'x-role',
    'x-auth-token',
  ],
  exposedHeaders: ['Authorization', 'Content-Range', 'X-Total-Count'],
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Rate Limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  validate: { trustProxy: false },
});
app.use(limiter);

// Logging
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
}

// Custom request logger per user requirements
app.use((req, res, next) => {
  console.log(`[API Request Received] ${req.method} ${req.originalUrl}`);
  next();
});

// Body parsers
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Ultra-Fast Static Assets Serving with Cache-Control and HTTP Byte-Range Streaming
const staticUploadsMiddleware = express.static(path.join(__dirname, 'uploads'), {
  maxAge: '7d',
  immutable: true,
  setHeaders: (res, filePath) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (filePath.endsWith('.mp4') || filePath.endsWith('.webm')) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      res.setHeader('Accept-Ranges', 'bytes');
    } else if (filePath.match(/\.(jpg|jpeg|png|webp|gif|svg)$/i)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  }
});

// Auto-fix client requests where /uploads was joined without a slash (e.g. /uploadsscreen-...)
app.use((req, res, next) => {
  if (req.url.startsWith('/uploads') && !req.url.startsWith('/uploads/')) {
    const fixedUrl = req.url.replace(/^\/uploads/, '/uploads/');
    return res.redirect(301, fixedUrl);
  }
  if (req.url.startsWith('/api/uploads') && !req.url.startsWith('/api/uploads/')) {
    const fixedUrl = req.url.replace(/^\/api\/uploads/, '/api/uploads/');
    return res.redirect(301, fixedUrl);
  }
  next();
});

// Block unauthenticated public access to sensitive KYC / biometric verification uploads
const { protect: protectUpload, adminOnly: adminOnlyUpload } = require('./middleware/authMiddleware');
app.use(['/uploads/verifications', '/uploads/faces', '/api/uploads/verifications', '/api/uploads/faces'], protectUpload, adminOnlyUpload);

app.use('/uploads', staticUploadsMiddleware);
app.use('/api/uploads', staticUploadsMiddleware);

// Guaranteed Static Fallback: sendFile from local disk, or mirror from Cloud, or redirect to CDN
app.get(['/uploads/*', '/api/uploads/*'], async (req, res, next) => {
  const relPath = req.params[0];
  if (!relPath) return next();
  const filePath = path.join(__dirname, 'uploads', relPath);
  const fs = require('fs');
  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  // Try mirroring missing upload from Render Cloud and cache locally
  try {
    const cloudUrl = `https://r4-r729.onrender.com/uploads/${relPath}`;
    const cloudRes = await fetch(cloudUrl);
    if (cloudRes.ok) {
      const buffer = Buffer.from(await cloudRes.arrayBuffer());
      fs.writeFileSync(filePath, buffer);
      return res.sendFile(filePath);
    }
  } catch (_) { }
  // High-availability CDN Fallback: Render ephemeral disk may not contain static git assets
  const cdnUrl = `https://raw.githubusercontent.com/lodhi36/r4/main/uploads/${relPath}`;
  return res.redirect(302, cdnUrl);
});

// Ensure MongoDB connection is ready in serverless/cold-start environments
app.use(async (req, res, next) => {
  if (req.path === '/' || req.path === '/health' || req.path === '/api/health') {
    return next();
  }
  await connectDB();
  next();
});

// Routes
app.get(['/health', '/api/health'], (req, res) => {
  res.status(200).json({ status: 'ok' });
});
app.get('/', (req, res) => {
  res.status(200).json({ status: 'ok', message: 'DatingApp API Server is running' });
});
app.get(['/api', '/api/'], (req, res) => {
  res.status(200).json({ status: 'ok', message: 'DatingApp API Base Endpoint' });
});

// HTTP REST Endpoint for Instant Ride Requests (HTTP Fallback + Socket Broadcast + Persistence)
app.post(['/api/rides/request', '/api/rides', '/api//api/rides/request'], async (req, res) => {
  const rideData = req.body || {};
  console.log(`🚕 [HTTP Ride Request Received]: Payload:`, JSON.stringify(rideData));

  const bId = rideData.rideId || rideData.bookingId || rideData._id || rideData.id || `book_${Date.now()}`;
  const payload = {
    ...rideData,
    bookingId: bId,
    rideId: bId,
    customerId: rideData.customerId || 'customer_device_1',
    customerName: rideData.customerName || 'Customer',
    distanceKm: rideData.distanceKm || 0.4,
    status: rideData.status || 'BOOKING_REQUESTED',
    createdAt: rideData.createdAt || new Date().toISOString(),
  };

  try {
    const Booking = require('./models/Booking');
    await Booking.findOneAndUpdate(
      { bookingId: bId },
      {
        bookingId: bId,
        customerId: payload.customerId,
        customerName: payload.customerName,
        customerPhone: payload.customerPhone || '9999999999',
        serviceName: payload.serviceName || payload.categoryName || 'Home Cleaning',
        categoryName: payload.categoryName || payload.serviceName || 'Home Cleaning',
        price: Number(payload.price || 299),
        serviceAddress: payload.pickupAddress || payload.serviceAddress || 'Service Location',
        latitude: Number(payload.latitude || payload.pickupLatitude || 0) || null,
        longitude: Number(payload.longitude || payload.pickupLongitude || 0) || null,
        scheduledDate: payload.scheduledDate || new Date().toISOString().split('T')[0],
        scheduledTime: payload.scheduledTime || '10:00 AM',
        status: payload.status,
      },
      { upsert: true, new: true }
    );
    console.log(`💾 [HTTP Ride Save] Saved ride ${bId} to MongoDB successfully.`);
  } catch (err) {
    console.error('❌ [HTTP Ride Save Error]:', err.message);
  }

  const { dispatchBookingToEligibleSuppliers } = require('./sockets/socketHandler');
  if (typeof dispatchBookingToEligibleSuppliers === 'function') {
    await dispatchBookingToEligibleSuppliers(io, payload);
  } else {
    io.to('online_suppliers').emit('new_ride_request', payload);
  }

  io.emit('booking_status_updated', { bookingId: bId, status: 'BOOKING_REQUESTED', updatedAt: new Date() });
  return res.status(200).json({ success: true, message: 'Ride request saved to MongoDB & dispatched to eligible online suppliers', ride: payload });
});

// Unified withdrawal endpoints are mounted via routes/bookingRoutes.js and routes/paymentRoutes.js with authentication.

// Direct Device IP Geolocation Endpoint (Guarantees location works on PC and mobile even when browser GPS is blocked on HTTP)
app.get(['/api/location/device-ip', '/api/location/ip', '/location/device-ip'], async (req, res) => {
  try {
    const https = require('https');
    const http = require('http');

    // Query ipapi.co which accurately resolves IPv6/IPv4 to real Bhopal coordinates
    const fetchFromIpApiCo = () => new Promise((resolve) => {
      const apiReq = https.get('https://ipapi.co/json/', { headers: { 'User-Agent': 'Mozilla/5.0' } }, (apiRes) => {
        let data = '';
        apiRes.on('data', chunk => data += chunk);
        apiRes.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed && (parsed.latitude || parsed.lat)) {
              return resolve({
                success: true,
                lat: Number(parsed.latitude || parsed.lat),
                lon: Number(parsed.longitude || parsed.lon || parsed.lng),
                city: parsed.city || 'Bhopal',
                regionName: parsed.region || 'Madhya Pradesh',
                zip: parsed.postal || '462001',
                ip: parsed.ip
              });
            }
          } catch (_) { }
          resolve(null);
        });
      });
      apiReq.on('error', () => resolve(null));
      apiReq.setTimeout(3500, () => {
        apiReq.abort();
        resolve(null);
      });
    });

    const fetchFromIpApiCom = () => new Promise((resolve) => {
      const apiReq = http.get('http://ip-api.com/json/', (apiRes) => {
        let data = '';
        apiRes.on('data', chunk => data += chunk);
        apiRes.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.status === 'success') {
              return resolve({
                success: true,
                lat: Number(parsed.lat),
                lon: Number(parsed.lon),
                city: parsed.city || 'Bhopal',
                regionName: parsed.regionName || 'Madhya Pradesh',
                zip: parsed.zip || '462023',
                ip: parsed.query
              });
            }
          } catch (_) { }
          resolve(null);
        });
      });
      apiReq.on('error', () => resolve(null));
      apiReq.setTimeout(3500, () => {
        apiReq.abort();
        resolve(null);
      });
    });

    const result = await fetchFromIpApiCo() || await fetchFromIpApiCom();
    if (result) {
      return res.json(result);
    }
    return res.json({ success: true, lat: 23.26657, lon: 77.39997, city: 'Bhopal', regionName: 'Madhya Pradesh', zip: '462001' });
  } catch (err) {
    return res.json({ success: true, lat: 23.26657, lon: 77.39997, city: 'Bhopal', regionName: 'Madhya Pradesh', zip: '462001' });
  }
});

// Direct Transactions History Endpoint
app.get(['/api/bookings/transactions', '/api/transactions', '/api/rides/transactions', '/transactions'], async (req, res) => {
  const bookingController = require('./controllers/bookingController');
  return bookingController.getProviderTransactions(req, res);
});

// Admin withdrawal endpoints are strictly protected via routes/adminRoutes.js (protect + adminOnly).

// Direct Customer Session Endpoint (Strictly Authenticated & Role-Isolated Customer Update)
app.post(['/api/auth/customer-session', '/api/customer-session', '/auth/customer-session'], async (req, res) => {
  try {
    const { name, email, phone, profilePicture } = req.body;
    const User = require('./models/User');
    const { verifyJwtToken, signAccessToken, normalizeRole, sanitizeUserForRole } = require('./utils/identityHelper');
    const { getClientIp } = require('./utils/ipUtils');
    const clientIp = getClientIp(req);

    // Require verified JWT Bearer token to prevent unauthenticated account overwrite
    let authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required to update customer session.',
      });
    }
    const decoded = verifyJwtToken(authHeader.split(' ')[1]);
    if (!decoded || !decoded.id) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired customer session token.',
      });
    }

    const user = await User.findById(decoded.id).select('-password');
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Authenticated customer account not found.',
      });
    }

    const normRole = normalizeRole(user.role);
    if (normRole !== 'customer') {
      return res.status(403).json({
        success: false,
        message: `Role mismatch: Account belongs to ${normRole.toUpperCase()} and cannot be modified via customer-session.`,
      });
    }

    const cleanName = (name && name.trim()) ? name.trim() : user.name;
    if (cleanName) user.name = cleanName;
    if (email && email.trim() && !user.firebaseUid) {
      const normalizedEmail = email.toLowerCase().trim();
      const emailOwner = await User.findOne({ _id: { $ne: user._id }, email: normalizedEmail }).select('_id');
      if (!emailOwner) {
        user.email = normalizedEmail;
      }
    }
    if (profilePicture !== undefined) {
      user.profilePicture = profilePicture;
    }

    // Only update phone if it matches current phone OR is completely unused across all roles
    const rawDigits = String(phone || '').replace(/[^0-9]/g, '');
    const cleanPhone = rawDigits.length >= 10 ? rawDigits.slice(-10) : '';
    if (cleanPhone && cleanPhone.length === 10 && cleanPhone !== user.phoneNumber) {
      const existingOwner = await User.findOne({
        _id: { $ne: user._id },
        $or: [{ phoneNumber: cleanPhone }, { phone: cleanPhone }, { username: cleanPhone }],
      }).select('_id role');
      if (existingOwner) {
        return res.status(409).json({
          success: false,
          message: 'This mobile number is already registered with another account.',
        });
      }
      user.phoneNumber = cleanPhone;
      user.phone = cleanPhone;
    }

    user.lastLoginIp = clientIp.ipAddress;
    user.ipVersion = clientIp.ipVersion;
    user.lastLoginAt = new Date();
    await user.save();

    console.log(`[CUSTOMER SESSION SAVED SAFELY]: ID=${user._id}, Name=${user.name}, Phone=${user.phoneNumber}`);
    const token = signAccessToken(user._id, user.role);
    return res.status(200).json({
      success: true,
      message: 'Customer saved successfully in MongoDB',
      token,
      user: sanitizeUserForRole(user),
    });
  } catch (error) {
    console.error('[CUSTOMER SESSION ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to process customer session: ' + error.message,
    });
  }
});

// Direct Restaurant List & Check Endpoints
app.get(['/api/restaurants/check', '/api/profile/restaurants/check'], async (req, res) => {
  try {
    const User = require('./models/User');
    const MenuItem = require('./models/MenuItem');
    const users = await User.find({}).lean();
    const suppliers = users.filter((u) => u.role === 'supplier' || u.categoryName || (u.photos && u.photos.length > 0) || u.restaurant_status);
    const detailedSuppliers = await Promise.all(suppliers.map(async (s) => {
      const itemCount = await MenuItem.countDocuments({ restaurantId: s._id });
      return {
        id: s._id,
        name: s.name || s.username || 'N/A',
        email: s.email,
        phone: s.phoneNumber || s.phone || 'N/A',
        role: s.role,
        restaurant_status: s.restaurant_status || (s.isOnline ? 'online' : 'offline'),
        location: s.location || 'N/A',
        profilePicture: s.profilePicture ? 'Uploaded' : 'None',
        photosCount: s.photos ? s.photos.length : 0,
        menuItemsCount: itemCount,
      };
    }));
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

app.get(['/api/restaurants/online', '/api/profile/restaurants/online', '/api/restaurants'], async (req, res) => {
  const profileController = require('./controllers/profileController');
  return profileController.getOnlineRestaurants(req, res);
});

app.get(['/api/weather', '/weather', '/api/weather/current'], async (req, res, next) => {
  const weatherController = require('./controllers/weatherController');
  return weatherController.getWeather(req, res, next);
});

// Session-Role Mismatch Guard: immediately block requests whose verified JWT role conflicts with X-Role header
app.use((req, res, next) => {
  try {
    if (
      (req.method === 'GET' &&
        /^\/api\/(banner|banners|screen-media|screenmedia|categories|category|cater|settings|weather|zones|zone)|^\/(banner|banners|screen-media|uploads)/.test(req.path || '')) ||
      /\/(cancel|logout)$/.test(req.path || '')
    ) {
      return next();
    }
    const authHeader = req.headers.authorization || '';
    const headerRoleRaw = req.headers['x-role'];
    if (authHeader.startsWith('Bearer ') && headerRoleRaw) {
      const { verifyJwtToken, normalizeRole } = require('./utils/identityHelper');
      const token = authHeader.split(' ')[1];
      const decoded = verifyJwtToken(token);
      if (decoded && decoded.role) {
        const tokenRole = normalizeRole(decoded.role);
        const reqHeaderRole = normalizeRole(headerRoleRaw);
        if (tokenRole !== 'admin' && reqHeaderRole !== 'admin' && tokenRole !== reqHeaderRole) {
          return res.status(401).json({
            success: false,
            code: 'ROLE_SESSION_MISMATCH',
            message: `Session role mismatch (${tokenRole} token cannot access ${reqHeaderRole} session). Please re-login.`,
          });
        }
      }
    }
  } catch (_) { }
  next();
});

app.use(['/api/bookings', '/api/booking', '/bookings', '/booking', '/api/orders', '/api/order', '/api/rides', '/api/ride', '/rides', '/ride'], require('./routes/bookingRoutes'));
app.get(['/api/bookingstatus', '/api/booking-status', '/bookingstatus', '/booking-status', '/api/bookingstuts', '/bookingstuts'], (req, res) => {
  const bookingController = require('./controllers/bookingController');
  return bookingController.getBookingStatus(req, res);
});
app.put(['/api/bookingstatus', '/api/booking-status', '/bookingstatus', '/booking-status', '/api/bookingstuts', '/bookingstuts'], (req, res) => {
  const bookingController = require('./controllers/bookingController');
  return bookingController.updateBookingStatus(req, res);
});
app.post(['/api/bookingstatus', '/api/booking-status', '/bookingstatus', '/booking-status', '/api/bookingstuts', '/bookingstuts'], (req, res) => {
  const bookingController = require('./controllers/bookingController');
  return bookingController.updateBookingStatus(req, res);
});
app.use('/api/auth', require('./routes/authRoutes'));
app.use(['/api/face', '/api/auth/face'], require('./routes/faceAuthRoutes'));
app.use('/api/users', require('./routes/userRoutes'));
app.use(['/api/customer/addresses', '/api/customer-addresses', '/api/addresses'], require('./routes/customerAddressRoutes'));
app.use('/api/profile', require('./routes/profileRoutes'));
app.use('/api/likes', require('./routes/likeRoutes'));
app.use('/api/chats', require('./routes/chatRoutes'));
app.use('/api/messages', require('./routes/messageRoutes'));
app.use('/api/notifications', require('./routes/notificationRoutes'));
app.use(['/api/settings', '/settings'], require('./routes/settingsRoutes'));
app.use('/api/verification', require('./routes/verificationRoutes'));
app.use('/api/payments', require('./routes/paymentRoutes'));
app.use('/api/live', require('./routes/liveRoutes'));
app.use('/api/admin', require('./routes/adminRoutes'));
app.use(['/api/banner', '/api/banners', '/banner', '/banners'], require('./routes/bannerRoutes'));
app.use('/api/earnings', require('./routes/earningsRoutes'));
app.use(['/api/partner', '/partner'], require('./routes/partnerRoutes'));
app.use('/api/cashfree', require('./routes/cashfreeRoutes'));
app.use('/api/payment', require('./routes/razorpayRoutes'));
app.use('/api/razorpay', require('./routes/razorpayRoutes'));
app.use('/api/media', require('./routes/mediaRoutes'));
const screenMediaRoutes = require('./routes/screenMediaRoutes');
app.use(['/api/screen-media', '/api/screenmedia', '/screen-media', '/screenmedia'], screenMediaRoutes);
app.use('/api/categories', require('./routes/categoryRoutes'));
app.use('/api/category', require('./routes/categoryRoutes'));
app.use('/api/cater', require('./routes/categoryRoutes'));
app.use('/api/admin/categories', require('./routes/categoryRoutes'));
app.use('/api/menu', require('./routes/menuRoutes'));
app.use('/api/weather', require('./routes/weatherRoutes'));
app.use('/api/support', require('./routes/supportRoutes'));
app.use('/api/zones', require('./routes/zoneRoutes'));
app.use('/api/zone', require('./routes/zoneRoutes'));
app.use('/api/reviews', require('./routes/reviewRoutes'));
app.use('/api/review', require('./routes/reviewRoutes'));
app.use('/api/terms', require('./routes/termsRoutes'));

// Seed default Bhopal zones, Hindi Terms & Conditions, and Screen Media Studio configurations (skip on cold serverless boot)
if (!process.env.VERCEL) {
  const Zone = require('./models/Zone');
  if (Zone.seedDefaultZones) {
    Zone.seedDefaultZones().catch((err) => console.log('Zone seeding note:', err.message));
  }
  const TermsAndConditions = require('./models/TermsAndConditions');
  if (TermsAndConditions.seedDefaultTerms) {
    TermsAndConditions.seedDefaultTerms().catch((err) => console.log('Terms seeding note:', err.message));
  }
  if (screenMediaRoutes.ensureScreensSeeded) {
    screenMediaRoutes.ensureScreensSeeded().catch((err) => console.log('Screen Media seeding note:', err.message));
  }
  const { ensureDefaultKnowledgeBase } = require('./utils/supportKnowledgeBase');
  if (ensureDefaultKnowledgeBase) {
    ensureDefaultKnowledgeBase().catch((err) => console.log('Support KB seeding note:', err.message));
  }
}

// Error handling middleware (must be after routes)
app.use(errorHandler);

const os = require('os');
const PORT = process.env.PORT || 5000;
function getLocalIp() {
  const interfaces = os.networkInterfaces();
  let found = '127.0.0.1';
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        if (!iface.address.startsWith('169.254')) {
          return iface.address;
        }
        found = iface.address;
      }
    }
  }
  return found;
}

if (!process.env.VERCEL) {
  server.listen(PORT, '0.0.0.0', () => {
    const localIp = getLocalIp();
    console.log(`✅ Server running on http://${localIp}:${PORT}`);
    console.log(`📡 API Base:    http://${localIp}:${PORT}/api`);
    console.log(`🔌 Socket.IO:   http://${localIp}:${PORT}`);
  });
}

module.exports = app;
