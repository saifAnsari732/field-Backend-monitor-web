const express = require('express');
const router = express.Router();
const { protect, authorize } = require('../middleware/auth.middleware');
const { Notification } = require('../models/index');
const User = require('../models/User.model');
const { sendNotification } = require('../services/notification.service');
const { isFirebaseReady } = require('../services/firebase.service');

router.get('/', protect, async (req, res) => {
  try {
    // Silently mark legacy auto-stop notifications as read in background
    Notification.updateMany(
      {
        recipient: req.user._id,
        isRead: false,
        $or: [
          { title: /Tracking stopped automatically/i },
          { message: /without accepted GPS movement/i }
        ]
      },
      { $set: { isRead: true } }
    ).catch(() => {});

    // Exclude legacy auto-stop notifications from payload
    const filter = {
      recipient: req.user._id,
      title: { $not: /Tracking stopped automatically/i },
      message: { $not: /without accepted GPS movement/i }
    };

    const notifications = await Notification.find(filter).sort({ createdAt: -1 }).limit(50);
    const unread = await Notification.countDocuments({ ...filter, isRead: false });
    res.json({ success: true, notifications, unread });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

router.put('/read-all', protect, async (req, res) => {
  try {
    await Notification.updateMany({ recipient: req.user._id, isRead: false }, { isRead: true });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// Register or refresh native FCM device token for screen-off push notifications
router.post('/register-token', protect, async (req, res) => {
  try {
    const { fcmToken } = req.body;
    if (!fcmToken || typeof fcmToken !== 'string') {
      return res.status(400).json({ success: false, message: 'Valid fcmToken is required' });
    }
    await User.findByIdAndUpdate(req.user._id, { fcmToken: fcmToken.trim() });
    res.json({ success: true, message: 'FCM token registered', firebaseReady: isFirebaseReady() });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Trigger a high-volume real-time test notification to the logged-in user (or target recipient)
router.post('/test-push', protect, async (req, res) => {
  try {
    const { recipientId, title, message } = req.body || {};
    const targetId = recipientId || req.user._id;
    const io = req.app?.get('io');
    const notif = await sendNotification(io, {
      recipient: targetId,
      sender: req.user._id,
      type: 'alert',
      title: title || '🚨 High-Priority Field Alert',
      message: message || 'Real-time high-volume notification test (works with screen off).',
      highVolume: true,
    });
    res.json({ success: true, notification: notif, firebaseReady: isFirebaseReady() });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Admin / Manager Power Button: Send real-time full-screen high-volume push alert to 1, selected, or all org employees
router.post(
  '/admin-broadcast',
  protect,
  authorize('ADMIN', 'ORG_ADMIN', 'HR', 'MANAGER'),
  async (req, res) => {
    try {
      const {
        target = 'all',
        recipientId,
        recipientIds,
        title,
        message,
        priority = 'urgent',
        highVolume = true,
        fullScreenAlert = true,
        includeSelf = false,
      } = req.body || {};

      if (!title || !String(title).trim() || !message || !String(message).trim()) {
        return res.status(400).json({ success: false, message: 'Alert title and message are required.' });
      }

      const roleUpper = String(req.user?.role || '').toUpperCase();
      const isSuperAdmin = ['SUPER_ADMIN', 'SUPERADMIN'].includes(roleUpper);
      const orgId = req.user?.organizationId?._id || req.user?.organizationId || null;

      const userQuery = {
        status: { $ne: 'blocked' },
        isActive: { $ne: false },
      };
      if (!isSuperAdmin && orgId) {
        userQuery.organizationId = orgId;
      }

      if (target === 'single' && recipientId) {
        userQuery._id = recipientId;
      } else if (Array.isArray(recipientIds) && recipientIds.length > 0) {
        userQuery._id = { $in: recipientIds };
      } else if (!includeSelf) {
        userQuery._id = { $ne: req.user._id };
      }

      const targetUsers = await User.find(userQuery).select('_id name').lean();
      if (!targetUsers.length) {
        return res.status(404).json({ success: false, message: 'No matching active employees found.' });
      }

      const io = req.app?.get('io');
      const alertData = {
        priority: priority || 'urgent',
        highVolume: Boolean(highVolume),
        fullScreenAlert: Boolean(fullScreenAlert),
        senderName: req.user?.name || 'Admin',
        senderRole: req.user?.role || 'ADMIN',
      };

      const results = await Promise.allSettled(
        targetUsers.map((u) =>
          sendNotification(io, {
            recipient: u._id,
            sender: req.user._id,
            type: 'urgent_alert',
            title: String(title).trim(),
            message: String(message).trim(),
            data: alertData,
            highVolume: Boolean(highVolume),
          })
        )
      );

      const sentCount = results.filter((r) => r.status === 'fulfilled').length;
      res.status(201).json({
        success: true,
        sentCount,
        totalTargets: targetUsers.length,
        firebaseReady: isFirebaseReady(),
        message: `High-priority alert sent to ${sentCount} employee(s).`,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  }
);

module.exports = router;
