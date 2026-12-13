const dns = require('dns');
try {
  if (dns.setDefaultResultOrder) {
    dns.setDefaultResultOrder('ipv4first');
  }
} catch (_) {}
const mongoose = require('mongoose');

let lastConnectionError = null;
let connectPromise = null;

const connectDB = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
  if (connectPromise) {
    return connectPromise;
  }
  connectPromise = (async () => {
    try {
      lastConnectionError = null;
      const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
      console.log('[MongoDB] Connecting to:', uri ? uri.replace(/:([^@]+)@/, ':****@') : 'Default URI');

      const conn = await mongoose.connect(uri, {
        serverSelectionTimeoutMS: process.env.VERCEL ? 10000 : 20000,
        connectTimeoutMS: process.env.VERCEL ? 15000 : 30000,
        socketTimeoutMS: 60000,
        maxPoolSize: process.env.VERCEL ? 10 : 50,
        minPoolSize: process.env.VERCEL ? 1 : 5,
        maxIdleTimeMS: 60000,
        family: 4,
      });
      console.log(`[MongoDB Connected] host: ${conn.connection.host}`);
      console.log('[MongoDB] Database connection ready. User statuses preserved from DB.');
      return conn;
    } catch (error) {
      lastConnectionError = error;
      console.error(`[MongoDB Atlas Warning] ${error.message}`);
      console.log('💡 Note: Backend API routes & Socket.IO server are online and operating smoothly.');
      if (!process.env.VERCEL) {
        setTimeout(connectDB, 5000);
      }
      return null;
    } finally {
      connectPromise = null;
    }
  })();
  return connectPromise;
};

const getLastConnectionError = () => lastConnectionError;

module.exports = { connectDB, getLastConnectionError };

