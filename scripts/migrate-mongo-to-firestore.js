/**
 * migrate-mongo-to-firestore.js
 *
 * Migrates MongoDB collections into Cloud Firestore (`kisanconnect-saas`).
 * Usage:
 *   node scripts/migrate-mongo-to-firestore.js
 *   node scripts/migrate-mongo-to-firestore.js --only=organizations,users,meetings
 *   node scripts/migrate-mongo-to-firestore.js --uri="mongodb+srv://..."
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { getFirestore, isFirebaseReady } = require('../services/firebase.service');

const args = process.argv.slice(2);
const getArg = (prefix) => {
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
};

const mongoUri = getArg('--uri=') || process.env.MONGODB_URI;
const onlyList = getArg('--only=') ? getArg('--only=').split(',').map((s) => s.trim().toLowerCase()) : null;
const includeRawGps = args.includes('--include-raw-gps');
const RAW_HEAVY_COLLECTIONS = new Set(['trackingpoints', 'distanceledgers', 'activitylogs', 'notifications']);
const BATCH_SIZE = 400;

function serializeForFirestore(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val;
  if (mongoose.Types.ObjectId.isValid(val) && typeof val === 'object' && val._bsontype === 'ObjectId') {
    return val.toString();
  }
  if (Array.isArray(val)) {
    return val.map(serializeForFirestore);
  }
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === '__v' || v === undefined) continue;
      out[k] = serializeForFirestore(v);
    }
    return out;
  }
  return val;
}

async function migrateCollection(db, firestore, colName) {
  const cursor = db.collection(colName).find({});
  let batch = firestore.batch();
  let batchCount = 0;
  let totalMigrated = 0;

  for await (const doc of cursor) {
    const docId = doc._id ? doc._id.toString() : firestore.collection(colName).doc().id;
    const cleanDoc = serializeForFirestore(doc);
    cleanDoc.id = docId;

    const ref = firestore.collection(colName).doc(docId);
    batch.set(ref, cleanDoc, { merge: true });
    batchCount++;
    totalMigrated++;

    if (batchCount >= BATCH_SIZE) {
      await batch.commit();
      batch = firestore.batch();
      batchCount = 0;
    }
  }

  if (batchCount > 0) {
    await batch.commit();
  }

  console.log(`✅ Migrated [${colName}]: ${totalMigrated} documents`);
  return totalMigrated;
}

(async () => {
  if (!isFirebaseReady()) {
    console.error('❌ Cannot migrate: firebase-service-account.json is missing in field-Backend-monitor-web/.');
    console.error('   Download it from Firebase Console -> Project Settings -> Service accounts -> Generate new private key.');
    process.exit(1);
  }

  if (!mongoUri) {
    console.error('❌ Cannot migrate: MONGODB_URI is not set.');
    process.exit(1);
  }

  const firestore = getFirestore();
  await mongoose.connect(mongoUri);
  console.log('🔌 Connected to MongoDB. Starting Cloud Firestore migration...');

  const collections = await mongoose.connection.db.listCollections().toArray();
  const targetNames = collections
    .map((c) => c.name)
    .filter((name) => !onlyList || onlyList.includes(name.toLowerCase()))
    .filter((name) => includeRawGps || !RAW_HEAVY_COLLECTIONS.has(name.toLowerCase()));

  let grandTotal = 0;
  for (const colName of targetNames) {
    grandTotal += await migrateCollection(mongoose.connection.db, firestore, colName);
  }

  console.log(`🎉 Migration complete! Total documents synced to Firestore: ${grandTotal}`);
  await mongoose.disconnect();
  process.exit(0);
})().catch((err) => {
  console.error('❌ Migration failed:', err);
  process.exit(1);
});
