const Notification = require('../models/Notification');
const User = require('../models/User');
const { sendPushNotification } = require('./firebase');

/**
 * Builds rich dynamic category-specific metadata from a booking document.
 * Retrieves:
 *  - storeName (e.g. Geeta Fashion)
 *  - storeCategory (e.g. Fashion, Food, Grocery, etc.)
 *  - storeLogo
 *  - productName (e.g. Men's Premium Shirt)
 *  - productThumbnail
 *  - orderId
 *  - customerName, customerPhone
 *  - riderName, riderPhone, riderPhoto
 */
const buildDynamicNotificationPayload = (booking = {}, extra = {}) => {
  if (!booking) return extra;

  const rawCat = (booking.categoryName || booking.businessCategoryName || booking.serviceName || booking.supplierCategory || 'Store').toLowerCase();
  let categoryLabel = 'Store';
  if (rawCat.includes('food') || rawCat.includes('restaurant')) categoryLabel = 'Food & Dining';
  else if (rawCat.includes('fashion') || rawCat.includes('cloth')) categoryLabel = 'Fashion';
  else if (rawCat.includes('groc') || rawCat.includes('kirana')) categoryLabel = 'Grocery';
  else if (rawCat.includes('veg') || rawCat.includes('fruit')) categoryLabel = 'Vegetables & Fruits';
  else if (rawCat.includes('elect')) categoryLabel = 'Electronics';
  else if (rawCat.includes('toy')) categoryLabel = 'Toys & Games';
  else if (rawCat.includes('beauty')) categoryLabel = 'Beauty';

  const items = Array.isArray(booking.items) && booking.items.length > 0 ? booking.items : [];
  const primaryItem = items[0] || {};

  const productName = primaryItem.name || primaryItem.title || booking.serviceName || 'Order Item';
  const productThumbnail = primaryItem.image || primaryItem.photo || booking.serviceImage || booking.image || '';

  const storeName = booking.restaurantName || booking.storeName || booking.partnerName || 'Store Partner';
  const storeLogo = booking.restaurantLogo || booking.storeLogo || '';

  const orderId = String(booking.bookingId || booking._id || '');

  return {
    orderId,
    bookingId: orderId,
    storeName,
    storeCategory: categoryLabel,
    storeLogo,
    productName,
    productThumbnail,
    itemCount: items.length || 1,
    customerName: booking.customerName || null,
    customerPhone: booking.customerPhone || null,
    riderName: booking.providerName || booking.riderName || null,
    riderPhone: booking.providerPhone || booking.riderPhone || null,
    riderPhoto: booking.providerPhoto || booking.riderPhoto || null,
    status: booking.status || 'ORDER_UPDATE',
    ...extra,
  };
};

const sendNotification = async (receiverId, senderId, type, text, ioInstance = null, dataPayload = {}) => {
  try {
    const bIdStr = String(dataPayload.bookingId || dataPayload.orderId || '');
    const statusKey = String(dataPayload.status || dataPayload.statusKey || type || 'NOTIFICATION');
    const title = dataPayload.title || type || 'Order Update';

    // 1. Save notification to Database
    const notification = await Notification.create({
      receiver: receiverId,
      sender: senderId,
      type,
      text,
      title,
      orderId: bIdStr || null,
      bookingId: bIdStr || null,
      statusKey,
      data: dataPayload,
      isRead: false,
    });

    // Populate sender details
    const populated = await Notification.findById(notification._id)
      .populate('sender', 'username name profilePicture')
      .exec();

    // 2. Deliver via Socket.IO if user is online
    if (ioInstance) {
      const roomName = `user_${receiverId}`;
      const idStr = String(receiverId);

      // Emit to user rooms and direct ID
      ioInstance.to(roomName).emit('order_notification_updated', populated);
      ioInstance.to(roomName).emit('notification_updated', populated);
      ioInstance.to(roomName).emit('new_notification', populated);
      ioInstance.to(roomName).emit('receive_notification', populated);

      if (bIdStr) {
        const orderEventPayload = {
          bookingId: bIdStr,
          orderId: bIdStr,
          status: statusKey,
          orderStatus: statusKey,
          title,
          message: text,
          notification: populated,
          ...dataPayload,
        };
        ioInstance.to(roomName).emit('order_status_updated', orderEventPayload);
        ioInstance.to(idStr).emit('order_status_updated', orderEventPayload);
      }

      ioInstance.to(idStr).emit('order_notification_updated', populated);
      ioInstance.to(idStr).emit('new_notification', populated);
      ioInstance.to(idStr).emit('receive_notification', populated);

      console.log(`📢 [NOTIF SOCKET EMITTED] Emitted notification to user ${idStr} for order ${bIdStr || 'general'}: "${text}"`);
    }

    // 3. Trigger Actual FCM Push Notification
    const receiver = await User.findById(receiverId);
    if (receiver && receiver.pushToken && receiver.notificationsEnabled) {
      console.log(`[Push Notification] Sending to Token: ${receiver.pushToken} | Title: ${title} | Body: ${text}`);
      await sendPushNotification(receiver.pushToken, title, text, { ...dataPayload, type });
    }

    return populated;
  } catch (error) {
    console.error('Error in sendNotification service:', error);
  }
};

/**
 * Single Active Order Notification (Requirement 11)
 * Dynamically replaces/updates the single active order notification for the user.
 */
const updateOrSendOrderNotification = async (receiverId, senderId, orderId, statusKey, text, title, ioInstance = null, dataPayload = {}) => {
  try {
    if (!receiverId || !orderId) return null;
    const bIdStr = String(orderId);

    // Find existing notification for this order and receiver
    let existing = await Notification.findOne({
      receiver: receiverId,
      $or: [{ orderId: bIdStr }, { bookingId: bIdStr }],
    });

    let notification;
    if (existing) {
      existing.text = text;
      existing.title = title || 'Order Update';
      existing.statusKey = statusKey;
      existing.type = 'order_status';
      existing.isRead = false;
      existing.data = { ...dataPayload, orderId: bIdStr, statusKey };
      if (senderId) existing.sender = senderId;
      await existing.save();
      notification = existing;
      console.log(`🔔 [DYNAMIC NOTIF UPDATED] Order ${bIdStr} notification updated for user ${receiverId}: "${text}"`);
    } else {
      notification = await Notification.create({
        receiver: receiverId,
        sender: senderId || null,
        type: 'order_status',
        orderId: bIdStr,
        bookingId: bIdStr,
        statusKey: statusKey,
        title: title || 'Order Update',
        text: text,
        isRead: false,
        data: { ...dataPayload, orderId: bIdStr, statusKey },
      });
      console.log(`🔔 [DYNAMIC NOTIF CREATED] Order ${bIdStr} notification created for user ${receiverId}: "${text}"`);
    }

    const populated = await Notification.findById(notification._id)
      .populate('sender', 'username name profilePicture')
      .exec();

    if (ioInstance) {
      const roomName = `user_${receiverId}`;
      ioInstance.to(roomName).emit('order_notification_updated', populated);
      ioInstance.to(roomName).emit('notification_updated', populated);
      ioInstance.to(roomName).emit('receive_notification', populated);
    }

    // FCM Push Notification
    try {
      const receiver = await User.findById(receiverId).select('pushToken notificationsEnabled');
      if (receiver && receiver.pushToken && receiver.notificationsEnabled !== false) {
        await sendPushNotification(receiver.pushToken, title || 'Ride Hub Order', text, {
          ...dataPayload,
          orderId: bIdStr,
          bookingId: bIdStr,
          statusKey,
          type: 'order_status',
          channelId: dataPayload.channelId || 'order_updates_channel_v1',
        });
      }
    } catch (_) {}

    return populated;
  } catch (error) {
    console.error('Error in updateOrSendOrderNotification:', error);
    return null;
  }
};

/**
 * Idempotent Order Lifecycle Notification Dispatcher (Zero Duplicates across DB, Socket.IO & FCM)
 * Guaranteed unique per (receiverId, eventId).
 */
const resolveOrderAudioSpec = ({ type, statusKey, role, channelId, sound }) => {
  const normRole = String(role || 'customer').toLowerCase();
  const normType = String(type || statusKey || '').toUpperCase();
  const normStatus = String(statusKey || '').toUpperCase();

  let event_type = normType || 'ORDER_UPDATE';
  if (normType === 'NEW_ORDER' || normType === 'ORDER_PLACED') event_type = 'ORDER_PLACED';
  else if (normType === 'ORDER_ACCEPTED' || normStatus === 'RESTAURANT_ACCEPTED') event_type = 'ORDER_ACCEPTED';
  else if (normType === 'ORDER_PACKING' || normStatus === 'PACKING' || normStatus === 'FOOD_PREPARING') event_type = 'ORDER_PACKING';
  else if (normType === 'ORDER_READY' || normType === 'DELIVERY_REQUEST' || normStatus === 'FOOD_READY' || normStatus === 'READY') event_type = 'ORDER_READY';
  else if (normType === 'RIDER_ASSIGNED') event_type = 'RIDER_ASSIGNED';
  else if (normType === 'RIDER_REACHED_STORE' || normStatus === 'REACHED_RESTAURANT') event_type = 'RIDER_REACHED_STORE';
  else if (normType === 'ORDER_PICKED_UP' || normType === 'OUT_FOR_DELIVERY' || normStatus === 'PICKED_UP') event_type = 'ORDER_PICKED_UP';
  else if (normType === 'RIDER_REACHED_CUSTOMER' || normType === 'NEAR_CUSTOMER' || normType === 'REACHED_CUSTOMER' || normStatus === 'REACHED_CUSTOMER') event_type = 'RIDER_REACHED_CUSTOMER';
  else if (normType === 'ORDER_COMPLETED' || normType === 'ORDER_DELIVERED' || normStatus === 'DELIVERED' || normStatus === 'COMPLETED') event_type = 'ORDER_COMPLETED';
  else if (normType === 'ORDER_REJECTED' || normStatus === 'RESTAURANT_DECLINED') event_type = 'ORDER_REJECTED';
  else if (normType === 'ORDER_CANCELLED' || normStatus === 'CANCELLED') event_type = 'ORDER_CANCELLED';

  // Role-specific sound & Android channel mapping
  if (event_type === 'ORDER_PLACED' && normRole === 'supplier') {
    return {
      event_type,
      sound_key: 'supplier_loop',
      channelId: 'supplier_alert_channel_v2',
      sound: 'supplier_new_order_tone',
      loop: 'true',
      stopLoop: 'false',
    };
  }
  if (event_type === 'ORDER_CANCELLED' || event_type === 'ORDER_REJECTED') {
    return {
      event_type,
      sound_key: 'cancel',
      channelId: 'supplier_cancel_channel_v1',
      sound: 'order_cancel_tone',
      loop: 'false',
      stopLoop: normRole === 'supplier' ? 'true' : 'false',
    };
  }
  if (event_type === 'ORDER_READY' && normRole === 'rider') {
    return {
      event_type,
      sound_key: 'delivery',
      channelId: 'delivery_request_channel_v1',
      sound: 'delivery_request_tone',
      loop: 'false',
      stopLoop: 'false',
    };
  }
  if (event_type === 'RIDER_REACHED_STORE' || event_type === 'RIDER_REACHED_CUSTOMER') {
    return {
      event_type,
      sound_key: 'rider_arrived',
      channelId: 'rider_arrived_channel_v1',
      sound: 'rider_arrived_tone',
      loop: 'false',
      stopLoop: 'false',
    };
  }
  if (event_type === 'ORDER_PACKING' || event_type === 'ORDER_READY' || event_type === 'ORDER_PICKED_UP') {
    return {
      event_type,
      sound_key: 'order_update',
      channelId: 'order_update_channel_v1',
      sound: 'order_update_tone',
      loop: 'false',
      stopLoop: 'false',
    };
  }
  if (
    event_type === 'ORDER_PLACED' ||
    event_type === 'ORDER_ACCEPTED' ||
    event_type === 'RIDER_ASSIGNED' ||
    event_type === 'ORDER_COMPLETED'
  ) {
    return {
      event_type,
      sound_key: 'confirm',
      channelId: 'order_confirm_channel_v1',
      sound: 'order_confirm_tone',
      loop: 'false',
      stopLoop: event_type === 'ORDER_ACCEPTED' && normRole === 'supplier' ? 'true' : 'false',
    };
  }

  return {
    event_type,
    sound_key: sound && sound !== 'default' ? sound : 'order_update',
    channelId: channelId || 'order_updates_channel_v1',
    sound: sound || 'order_update_tone',
    loop: 'false',
    stopLoop: 'false',
  };
};

const dispatchOrderEventNotification = async ({
  receiverId,
  senderId = null,
  role = 'customer',
  eventId,
  type = 'order_status',
  title,
  text,
  orderId = null,
  bookingId = null,
  statusKey = null,
  channelId = 'order_updates_channel_v1',
  sound = 'default',
  ioInstance = null,
  dataPayload = {},
}) => {
  try {
    if (!receiverId || !eventId || !text) return null;
    const bIdStr = String(bookingId || orderId || '');
    const cleanRole = ['customer', 'supplier', 'rider', 'admin', 'all'].includes(role) ? role : 'customer';
    const cleanTitle = title || 'Ride Hub Update';
    const cleanStatusKey = String(statusKey || type || 'ORDER_UPDATE');
    const audioSpec = resolveOrderAudioSpec({ type, statusKey: cleanStatusKey, role: cleanRole, channelId, sound });

    let notification;
    try {
      notification = await Notification.create({
        receiver: receiverId,
        sender: senderId || null,
        role: cleanRole,
        eventId: String(eventId),
        type,
        title: cleanTitle,
        text,
        orderId: bIdStr || null,
        bookingId: bIdStr || null,
        statusKey: cleanStatusKey,
        isRead: false,
        data: {
          ...dataPayload,
          eventId: String(eventId),
          role: cleanRole,
          orderId: bIdStr || undefined,
          bookingId: bIdStr || undefined,
          statusKey: cleanStatusKey,
          event_type: dataPayload.event_type || audioSpec.event_type,
          sound_key: dataPayload.sound_key || audioSpec.sound_key,
          loop: dataPayload.loop || audioSpec.loop,
          stopLoop: dataPayload.stopLoop || audioSpec.stopLoop,
        },
      });
    } catch (createErr) {
      // MongoDB duplicate key (11000) -> already dispatched for this (receiver, eventId)
      if (createErr && (createErr.code === 11000 || String(createErr.message || '').includes('duplicate key'))) {
        return null;
      }
      throw createErr;
    }

    const payload = {
      _id: notification._id,
      receiver: notification.receiver,
      sender: notification.sender,
      role: cleanRole,
      eventId: String(eventId),
      type,
      event_type: dataPayload.event_type || audioSpec.event_type,
      sound_key: dataPayload.sound_key || audioSpec.sound_key,
      loop: dataPayload.loop || audioSpec.loop,
      stopLoop: dataPayload.stopLoop || audioSpec.stopLoop,
      channelId: audioSpec.channelId,
      sound: audioSpec.sound,
      title: cleanTitle,
      text,
      orderId: bIdStr || null,
      bookingId: bIdStr || null,
      statusKey: cleanStatusKey,
      isRead: false,
      createdAt: notification.createdAt,
      data: notification.data,
    };

    if (ioInstance) {
      const roomName = `user_${receiverId}`;
      ioInstance.to(roomName).emit('receive_notification', payload);
    }

    // Single lightweight query for FCM token
    try {
      const receiver = await User.findById(receiverId).select('pushToken fcmToken notificationsEnabled').lean();
      const targetToken = receiver?.pushToken || receiver?.fcmToken;
      if (receiver && targetToken && receiver.notificationsEnabled !== false) {
        const isUrgentRequest =
          type === 'NEW_ORDER' ||
          type === 'DELIVERY_REQUEST' ||
          audioSpec.sound_key === 'supplier_loop' ||
          (audioSpec.event_type === 'ORDER_READY' && cleanRole === 'rider');
        await sendPushNotification(
          targetToken,
          cleanTitle,
          text,
          {
            ...dataPayload,
            eventId: String(eventId),
            role: cleanRole,
            orderId: bIdStr,
            bookingId: bIdStr,
            statusKey: cleanStatusKey,
            type,
            event_type: dataPayload.event_type || audioSpec.event_type,
            sound_key: dataPayload.sound_key || audioSpec.sound_key,
            loop: dataPayload.loop || audioSpec.loop,
            stopLoop: dataPayload.stopLoop || audioSpec.stopLoop,
            channelId: audioSpec.channelId,
            sound: audioSpec.sound,
            notificationId: String(notification._id),
            ...(isUrgentRequest ? { fullScreen: 'true' } : {}),
          },
          { channelId: audioSpec.channelId, sound: audioSpec.sound, dataOnly: isUrgentRequest }
        );
      }
    } catch (fcmErr) {
      console.warn('⚠️ [dispatchOrderEventNotification] FCM error:', fcmErr?.message);
    }

    return payload;
  } catch (error) {
    console.error('Error in dispatchOrderEventNotification:', error);
    return null;
  }
};

module.exports = {
  sendNotification,
  updateOrSendOrderNotification,
  dispatchOrderEventNotification,
  buildDynamicNotificationPayload,
  resolveOrderAudioSpec,
};
