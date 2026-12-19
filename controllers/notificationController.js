const Notification = require('../models/Notification');

// @desc    Get paginated notifications for a user
// @route   GET /api/notifications?page=1&limit=20
// @access  Private
const getNotifications = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const filter = { receiver: req.user.id, hiddenByReceiver: { $ne: true } };
    const [notifications, total, unreadCount] = await Promise.all([
      Notification.find(filter)
        .populate('sender', 'name username profilePicture')
        .select('title text image isRead createdAt type isAdminNotification sender orderId bookingId statusKey eventId role data')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Notification.countDocuments(filter),
      Notification.countDocuments({ receiver: req.user.id, isRead: false, hiddenByReceiver: { $ne: true } }),
    ]);

    res.json({
      success: true,
      notifications,
      page,
      limit,
      total,
      hasMore: skip + notifications.length < total,
      unreadCount,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Mark a notification as read
// @route   PUT /api/notifications/:id/read
// @access  Private
const markAsRead = async (req, res, next) => {
  try {
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, receiver: req.user.id },
      { isRead: true },
      { new: true }
    );

    if (!notification) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }

    res.json({ success: true, notification });
  } catch (error) {
    next(error);
  }
};

const getUnreadCount = async (req, res, next) => {
  try {
    const unreadCount = await Notification.countDocuments({
      receiver: req.user.id,
      isRead: false,
      hiddenByReceiver: { $ne: true },
    });
    res.json({ success: true, unreadCount });
  } catch (error) {
    next(error);
  }
};

// @desc    Mark all notifications as read
// @route   PUT /api/notifications/read-all
// @access  Private
const markAllAsRead = async (req, res, next) => {
  try {
    await Notification.updateMany(
      { receiver: req.user.id, isRead: false },
      { $set: { isRead: true } }
    );
    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete single notification
// @route   DELETE /api/notifications/:id
// @access  Private
const deleteNotification = async (req, res, next) => {
  try {
    const existing = await Notification.findOne({
      _id: req.params.id,
      receiver: req.user.id,
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    // Never delete Admin notifications from DB/Admin panel when delivery partner/user removes them from their inbox
    if (existing.isAdminNotification) {
      await Notification.updateOne(
        { _id: existing._id, receiver: req.user.id },
        { $set: { hiddenByReceiver: true, isRead: true } }
      );
    } else {
      await Notification.deleteOne({ _id: existing._id, receiver: req.user.id });
    }
    res.json({ success: true, message: 'Notification deleted from your inbox' });
  } catch (error) {
    next(error);
  }
};

// @desc    Clear all notifications for user (preserves Admin notification records & history)
// @route   DELETE /api/notifications/clear-all
// @access  Private
const clearAllNotifications = async (req, res, next) => {
  try {
    await Promise.all([
      Notification.updateMany(
        { receiver: req.user.id, isAdminNotification: true },
        { $set: { hiddenByReceiver: true, isRead: true } }
      ),
      Notification.deleteMany({ receiver: req.user.id, isAdminNotification: { $ne: true } }),
    ]);
    res.json({ success: true, message: 'All notifications cleared from your inbox' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getNotifications,
  markAsRead,
  getUnreadCount,
  markAllAsRead,
  deleteNotification,
  clearAllNotifications,
};
