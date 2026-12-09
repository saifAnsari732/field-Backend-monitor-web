const { Notification } = require('../models/index');
const User = require('../models/User.model');
const { sendHighPriorityPush, mirrorToFirestore } = require('./firebase.service');

/**
 * Creates a notification, emits it in real-time over WebSockets,
 * and sends a high-priority FCM push so the phone wakes & rings even with screen off.
 * @param {object} io - Socket.io server instance
 * @param {object} details - { recipient, sender, type, title, message, data, highVolume }
 */
const sendNotification = async (io, { recipient, sender, type, title, message, data, highVolume = true }) => {
  try {
    const notification = await Notification.create({
      recipient,
      sender,
      type,
      title,
      message,
      data,
    });

    // Mirror notification to Cloud Firestore if configured
    mirrorToFirestore('notifications', notification._id, {
      recipient: String(recipient),
      sender: sender ? String(sender) : null,
      type: type || 'alert',
      title,
      message,
      isRead: false,
      createdAt: notification.createdAt ? notification.createdAt.toISOString() : new Date().toISOString(),
    });

    if (io) {
      console.log(`📡 Emitting real-time notification to user_${recipient}: "${title}"`);
      io.to(`user_${recipient}`).emit('notification', notification);
    }

    // Send high-priority FCM push so screen-off / killed apps still wake & alert at high volume
    try {
      const userDoc = await User.findById(recipient).select('fcmToken name').lean();
      if (userDoc?.fcmToken) {
        const pushRes = await sendHighPriorityPush({
          fcmToken: userDoc.fcmToken,
          title,
          message,
          type,
          data: { ...(data || {}), notificationId: String(notification._id) },
          highVolume,
        });
        if (pushRes.sent) {
          console.log(`📲 [FCM] High-priority push sent to ${userDoc.name || recipient} (${pushRes.messageId})`);
        }
      }
    } catch (fcmErr) {
      console.warn('⚠️ [FCM] Lookup/send error:', fcmErr.message);
    }

    return notification;
  } catch (err) {
    console.error('❌ Error in sendNotification service:', err);
    throw err;
  }
};

module.exports = { sendNotification };
