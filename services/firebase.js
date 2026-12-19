const admin = require('firebase-admin');

const fs = require('fs');
const path = require('path');

// Initialize Firebase Admin SDK
if (!admin.apps.length) {
  try {
    const serviceAccountKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    const localJsonPath = path.join(__dirname, '../firebase-adminsdk.json');
    const rootJsonPath = path.join(__dirname, '../../../firebase-adminsdk.json');

    let credential;
    if (serviceAccountKey) {
      credential = admin.credential.cert(JSON.parse(serviceAccountKey));
      console.log('✅ Firebase Admin initialized from FIREBASE_SERVICE_ACCOUNT_KEY env.');
    } else if (fs.existsSync(localJsonPath)) {
      const serviceAccount = require(localJsonPath);
      credential = admin.credential.cert(serviceAccount);
      console.log('✅ Firebase Admin initialized from local firebase-adminsdk.json file.');
    } else if (fs.existsSync(rootJsonPath)) {
      const serviceAccount = require(rootJsonPath);
      credential = admin.credential.cert(serviceAccount);
      console.log('✅ Firebase Admin initialized from root firebase-adminsdk.json file.');
    }

    if (credential) {
      admin.initializeApp({ credential });
    } else {
      console.warn('⚠️ WARNING: FIREBASE_SERVICE_ACCOUNT_KEY is missing and firebase-adminsdk.json not found.');
      admin.initializeApp();
    }
  } catch (error) {
    console.error('Firebase admin initialization error:', error);
  }
}

const stringifyFcmData = (data = {}) => {
  const result = {};
  if (!data || typeof data !== 'object') return result;
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'string') {
      result[key] = val;
    } else if (typeof val === 'object') {
      try {
        result[key] = JSON.stringify(val);
      } catch (_) {
        result[key] = String(val);
      }
    } else {
      result[key] = String(val);
    }
  }
  return result;
};

const isInvalidTokenError = (err) => {
  const code = String(err?.code || err?.errorInfo?.code || '');
  const msg = String(err?.message || '');
  return (
    code.includes('registration-token-not-registered') ||
    code.includes('invalid-registration-token') ||
    msg.includes('Requested entity was not found') ||
    msg.includes('not a valid FCM registration token')
  );
};

const cleanupInvalidTokens = async (tokens = []) => {
  const clean = (tokens || []).filter((t) => typeof t === 'string' && t.trim().length > 0);
  if (clean.length === 0) return;
  try {
    const User = require('../models/User');
    await User.updateMany(
      { pushToken: { $in: clean } },
      { $set: { pushToken: '' } }
    );
    console.log(`🧹 [FCM] Cleaned up ${clean.length} invalid/unregistered FCM token(s).`);
  } catch (dbErr) {
    console.warn('⚠️ [FCM] Failed to cleanup invalid tokens:', dbErr?.message);
  }
};

const sendPushNotification = async (fcmToken, title, body, data = {}, options = {}) => {
  if (!fcmToken) return false;

  const stringData = stringifyFcmData({
    ...data,
    title: title || data?.title || '',
    body: body || data?.body || '',
    channelId: options.channelId || data?.channelId || 'order_updates_channel_v3',
    sound: options.sound || data?.sound || 'whats_ringtone',
  });
  const channelId = options.channelId || stringData.channelId || 'order_updates_channel_v3';
  const sound = options.sound || stringData.sound || 'whats_ringtone';
  const isDataOnly = options.dataOnly === true || stringData.fullScreen === 'true';

  const message = {
    ...(isDataOnly ? {} : {
      notification: {
        title,
        body,
      },
      android: {
        priority: 'high',
        notification: {
          sound,
          channelId,
        },
      },
    }),
    ...(isDataOnly ? {
      android: {
        priority: 'high',
      },
    } : {}),
    data: stringData,
    token: fcmToken,
    apns: {
      payload: {
        aps: {
          sound: 'default',
        },
      },
    },
  };

  try {
    const response = await admin.messaging().send(message);
    console.log('Successfully sent message:', response);
    return true;
  } catch (error) {
    console.error('Error sending push notification:', error?.code || error?.message || error);
    if (isInvalidTokenError(error)) {
      cleanupInvalidTokens([fcmToken]);
    }
    return false;
  }
};

const sendMulticastNotification = async (fcmTokens, title, body, data = {}, options = {}) => {
  if (!fcmTokens || fcmTokens.length === 0) return false;

  const stringData = stringifyFcmData({
    ...data,
    title: title || data?.title || '',
    body: body || data?.body || '',
    channelId: options.channelId || data?.channelId || 'order_updates_channel_v3',
    sound: options.sound || data?.sound || 'whats_ringtone',
  });
  const channelId = options.channelId || stringData.channelId || 'order_updates_channel_v3';
  const sound = options.sound || stringData.sound || 'whats_ringtone';

  const message = {
    notification: {
      title,
      body,
    },
    data: stringData,
    tokens: fcmTokens,
    android: {
      priority: 'high',
      notification: {
        sound,
        channelId,
      },
    },
    apns: {
      payload: {
        aps: {
          sound: 'default',
        },
      },
    },
  };

  try {
    const response = await admin.messaging().sendEachForMulticast(message);
    console.log(response.successCount + ' messages were sent successfully');
    
    // Check for failed tokens (e.g., unregistered devices) and remove them from DB
    if (response.failureCount > 0) {
      const invalidTokens = [];
      response.responses.forEach((resp, idx) => {
        if (!resp.success && isInvalidTokenError(resp.error)) {
          invalidTokens.push(fcmTokens[idx]);
        }
      });
      if (invalidTokens.length > 0) {
        cleanupInvalidTokens(invalidTokens);
      }
    }
    
    return response;
  } catch (error) {
    console.error('Error sending multicast push notification:', error);
    return false;
  }
};

module.exports = {
  admin,
  sendPushNotification,
  sendMulticastNotification,
};
