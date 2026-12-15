// Image storage on Cloudinary, using its HTTP API directly (no SDK).
// Env: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET, optional CLOUDINARY_FOLDER (default "runnermkt"),
// optional CLOUDINARY_API_BASE (tests). Photos are uploaded signed, so nobody else can write to the account.
const crypto = require("crypto");
const { HttpError } = require("./http-error");
const {
  fetch: ufetch,
  Agent,
  ProxyAgent,
  FormData: UFormData,
} = require("undici");

// Node's built-in fetch gives up connecting after 10 s, which is too short on slow or filtered networks.
// We allow 30 s, and follow HTTPS_PROXY when the machine sits behind a company proxy.
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
// Force IPv4 because this network's IPv6 connections to Cloudinary time out.
const direct = new Agent({
  connect: {
    family: 4,
    timeout: 30000,
  },
});
const viaProxy = proxy
  ? new ProxyAgent({ uri: proxy, connectTimeout: 30000 })
  : null;

// Values pasted into .env often carry stray spaces or quotes; they would break the signature or the address.
const env = (k) =>
  String(process.env[k] || "")
    .trim()
    .replace(/^["']|["']$/g, "");
const configured = () =>
  !!(
    env("CLOUDINARY_CLOUD_NAME") &&
    env("CLOUDINARY_API_KEY") &&
    env("CLOUDINARY_API_SECRET")
  );
const base = () =>
  `${env("CLOUDINARY_API_BASE") || "https://api.cloudinary.com"}/v1_1/${env("CLOUDINARY_CLOUD_NAME")}`;
const folder = (sub) =>
  [env("CLOUDINARY_FOLDER") || "runnermkt", sub].filter(Boolean).join("/");

// Cloudinary signs the sorted "key=value&..." string of the parameters (not file/api_key/resource_type) plus the secret.
const sign = (params) =>
  crypto
    .createHash("sha1")
    .update(
      Object.keys(params)
        .sort()
        .map((k) => `${k}=${params[k]}`)
        .join("&") + env("CLOUDINARY_API_SECRET"),
    )
    .digest("hex");

async function call(path, params, file) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signed = { ...params, timestamp };
  const form = new UFormData();
  for (const [k, v] of Object.entries(signed)) form.append(k, String(v));
  form.append("api_key", env("CLOUDINARY_API_KEY"));
  form.append("signature", sign(signed));
  if (file) form.append("file", file);
  let res;
  try {
    res = await ufetch(`${base()}${path}`, {
      method: "POST",
      body: form,
      dispatcher: viaProxy && base().startsWith("https:") ? viaProxy : direct,
      signal: AbortSignal.timeout(90000),
    });
  } catch (e) {
    // The real reason (DNS, firewall, certificate, timeout...) goes to the server log; the person only needs to know it failed.
    const why = [e?.name, e?.message, e?.cause?.code, e?.cause?.message]
      .filter(Boolean)
      .join(" | ");
    console.error(`[cloudinary] could not reach ${base()}${path}: ${why}`);
    throw new HttpError(
      502,
      e?.name === "TimeoutError"
        ? "The image service took too long to answer. Please try again."
        : "We couldn't reach the image service. Please try again.",
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("[cloudinary]", res.status, data?.error?.message);
    throw new HttpError(
      502,
      "The image couldn't be saved. Please try a different picture or try again.",
    );
  }
  return data;
}

/** Uploads a data URL ("data:image/jpeg;base64,...") into the given sub-folder. Returns { url, publicId }. */
async function uploadImage(dataUrl, sub) {
  if (!configured())
    throw new HttpError(
      503,
      "Image storage isn't set up yet. Please contact RunnerMKT support.",
      "images_unavailable",
    );
  const data = await call("/image/upload", { folder: folder(sub) }, dataUrl);
  return { url: data.secure_url, publicId: data.public_id };
}

/** Removes an uploaded image. Best effort: a failure is logged and never blocks the change that caused it. */
async function deleteImage(publicId) {
  if (!publicId || !configured()) return;
  try {
    await call("/image/destroy", { public_id: publicId, invalidate: "true" });
  } catch (e) {
    console.error("[cloudinary] delete failed:", e.message);
  }
}

module.exports = { configured, uploadImage, deleteImage, call };
