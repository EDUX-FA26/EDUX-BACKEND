const {
  S3Client,
} = require("@aws-sdk/client-s3");

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION,

  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY,
  },

  forcePathStyle: true,
});

const S3_BUCKET = process.env.S3_BUCKET;

/**
 * Chuẩn hóa storage_key cho SeaweedFS S3 (forcePathStyle):
 * - Chuyển backslash `\` thành `/`
 * - Bỏ leading slash `/` trùng lặp
 * - Bỏ bucket prefix dư thừa (`<S3_BUCKET>/`) nếu key đã bị gắn trùng
 */
function normalizeStorageKey(rawKey, bucket = S3_BUCKET) {
  if (!rawKey || typeof rawKey !== "string") return null;
  let key = rawKey.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (bucket) {
    const bucketPrefix = `${String(bucket).trim().replace(/^\/+|\/+$/g, "")}/`;
    if (bucketPrefix !== "/" && key.startsWith(bucketPrefix)) {
      key = key.slice(bucketPrefix.length).replace(/^\/+/, "");
    }
  }
  return key || null;
}

function buildSeaweedObjectUrl(storageKey, bucket = S3_BUCKET) {
  const endpoint = String(process.env.S3_ENDPOINT || "").trim().replace(/\/+$/, "");
  const cleanBucket = String(bucket || "").trim().replace(/^\/+|\/+$/g, "");
  const cleanKey = normalizeStorageKey(storageKey, cleanBucket) || "";
  if (!endpoint) return `s3://${cleanBucket}/${cleanKey}`;
  return `${endpoint}/${cleanBucket}/${cleanKey}`;
}

async function connectSeaweed() {
  try {
    console.log("🔄 Checking SeaweedFS S3...");

    await s3.config.credentials();

    console.log("✅ SeaweedFS S3 configured");
    console.log(`📦 Bucket: ${S3_BUCKET}`);
    console.log(`🌐 Endpoint: ${process.env.S3_ENDPOINT}`);
  } catch (error) {
    console.error("❌ SeaweedFS configuration failed:");
    console.error(error.message);

    throw error;
  }
}

module.exports = {
  s3,
  S3_BUCKET,
  connectSeaweed,
  normalizeStorageKey,
  buildSeaweedObjectUrl,
};