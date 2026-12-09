const fs = require('fs');
const path = require('path');

function loadFirebaseAppMod() {
  try { return require('firebase-admin/app'); } catch { return null; }
}
function loadFirestoreMod() {
  try { return require('firebase-admin/firestore'); } catch { return null; }
}
function loadMessagingMod() {
  try { return require('firebase-admin/messaging'); } catch { return null; }
}

let initialized = false;
let initAttempted = false;

/**
 * Lazily initializes Firebase Admin SDK using:
 * 1. FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON string in env, ideal for Render/cloud)
 * 2. FIREBASE_SERVICE_ACCOUNT_PATH (path to service account JSON)
 * 3. Local ./firebase-service-account.json in backend root
 */
function initFirebase() {
  const appMod = loadFirebaseAppMod();
  if (!appMod) return false;
  const { initializeApp, getApps, cert } = appMod;

  const hasApp = getApps().length > 0;
  if (initialized || hasApp) {
    initialized = true;
    return true;
  }
  if (initAttempted) return false;
  initAttempted = true;

  try {
    let credentialObj = null;

    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      credentialObj = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } else {
      const candidatePaths = [
        process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
        path.join(__dirname, '..', 'firebase-service-account.json'),
        path.join(__dirname, '..', 'kisanconnect-saas-firebase-adminsdk.json'),
      ].filter(Boolean);

      for (const filePath of candidatePaths) {
        if (fs.existsSync(filePath)) {
          credentialObj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          break;
        }
      }
    }

    if (!credentialObj) {
      console.warn('⚠️ [Firebase] Service account JSON not found. FCM & Firestore mirror disabled until configured.');
      return false;
    }

    initializeApp({
      credential: cert(credentialObj),
      projectId: credentialObj.project_id || process.env.FIREBASE_PROJECT_ID || 'kisanconnect-saas',
    });

    initialized = true;
    console.log(`🔥 [Firebase] Admin SDK initialized for project: ${credentialObj.project_id}`);
    return true;
  } catch (err) {
    console.error('❌ [Firebase] Failed to initialize Admin SDK:', err.message);
    return false;
  }
}

function getFirestore() {
  if (!initFirebase()) return null;
  const fsMod = loadFirestoreMod();
  return fsMod ? fsMod.getFirestore() : null;
}

function getMessaging() {
  if (!initFirebase()) return null;
  const msgMod = loadMessagingMod();
  return msgMod ? msgMod.getMessaging() : null;
}

function isFirebaseReady() {
  return initFirebase();
}

/**
 * Sends a high-priority FCM push notification that wakes up Android devices
 * even when the screen is off or the app is killed, using the high_volume_alerts channel.
 */
async function sendHighPriorityPush({ fcmToken, title, message, type = 'alert', data = {}, highVolume = true }) {
  if (!fcmToken || typeof fcmToken !== 'string' || fcmToken.trim().length < 20) {
    return { sent: false, reason: 'missing_or_invalid_fcm_token' };
  }

  const messaging = getMessaging();
  if (!messaging) {
    return { sent: false, reason: 'firebase_not_configured' };
  }

  // FCM data payload requires all values to be strings
  const stringData = {
    type: String(type || 'alert'),
    title: String(title || 'KisanConnect Alert'),
    message: String(message || ''),
    highVolume: String(Boolean(highVolume)),
    timestamp: String(Date.now()),
  };

  if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined && v !== null) {
        stringData[k] = typeof v === 'string' ? v : JSON.stringify(v);
      }
    }
  }

  const channelId = highVolume ? 'high_volume_alerts' : 'crm-alerts';

  const payload = {
    token: fcmToken.trim(),
    notification: {
      title: String(title || 'KisanConnect Alert'),
      body: String(message || ''),
    },
    data: stringData,
    android: {
      priority: 'high',
      ttl: 60 * 1000,
      notification: {
        channelId,
        sound: 'default',
        defaultSound: true,
        defaultVibrateTimings: true,
        visibility: 'public',
        notificationPriority: 'PRIORITY_MAX',
      },
    },
    apns: {
      headers: {
        'apns-priority': '10',
      },
      payload: {
        aps: {
          sound: 'default',
          'content-available': 1,
        },
      },
    },
  };

  try {
    const messageId = await messaging.send(payload);
    return { sent: true, messageId };
  } catch (err) {
    console.error('❌ [Firebase FCM] Push send failed:', err.code || err.message);
    return { sent: false, reason: err.code || err.message };
  }
}

function serializeDocForFirestore(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (depth > 8) return String(value);

  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  // Handle Mongoose ObjectId / BSON ObjectId
  if (typeof value.toHexString === 'function' || value._bsontype === 'ObjectId') {
    return value.toString();
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => serializeDocForFirestore(item, depth + 1))
      .filter((item) => item !== undefined);
  }

  if (typeof value === 'object') {
    const plain = typeof value.toObject === 'function' ? value.toObject({ getters: false, virtuals: false }) : value;
    const result = {};
    for (const [key, val] of Object.entries(plain)) {
      if (key === '__v' || key === 'password' || val === undefined) continue;
      if (key === '_id') {
        result.id = typeof val?.toString === 'function' ? val.toString() : String(val);
        continue;
      }
      if (Array.isArray(val) && val.length > 100) {
        result[`${key}Count`] = val.length;
        const sampled = val.slice(0, 25).concat(val.slice(-25));
        result[key] = serializeDocForFirestore(sampled, depth + 1);
        continue;
      }
      const serialized = serializeDocForFirestore(val, depth + 1);
      if (serialized !== undefined) {
        result[key] = serialized;
      }
    }
    return result;
  }

  return String(value);
}

/**
 * Optional Firestore mirror helper for offloading notifications / tracking / activity logs.
 */
async function mirrorToFirestore(collectionName, docId, payload) {
  try {
    const db = getFirestore();
    if (!db) return false;
    const cleanId = docId ? String(docId) : db.collection(collectionName).doc().id;
    const cleanPayload = serializeDocForFirestore(payload) || {};
    const fsMod = loadFirestoreMod();
    await db
      .collection(collectionName)
      .doc(cleanId)
      .set(
        {
          ...cleanPayload,
          syncedAt: fsMod?.FieldValue ? fsMod.FieldValue.serverTimestamp() : new Date().toISOString(),
        },
        { merge: true }
      );
    return true;
  } catch (err) {
    console.warn(`⚠️ [Firestore] Mirror failed (${collectionName}/${docId}):`, err.message);
    return false;
  }
}

/**
 * Mongoose plugin that non-blockingly mirrors saved/updated documents to Cloud Firestore
 * whenever Firebase Admin SDK is configured.
 */
function attachFirestoreSyncPlugin(schema, collectionName) {
  const syncDoc = (doc) => {
    if (!doc || !doc._id || !isFirebaseReady()) return;
    setImmediate(() => {
      mirrorToFirestore(collectionName, doc._id, doc).catch(() => {});
    });
  };

  schema.post('save', syncDoc);
  schema.post('findOneAndUpdate', syncDoc);
}

module.exports = {
  initFirebase,
  isFirebaseReady,
  getFirestore,
  getMessaging,
  sendHighPriorityPush,
  mirrorToFirestore,
  serializeDocForFirestore,
  attachFirestoreSyncPlugin,
};
