// Checks a photo sent as a data URL before it goes to image storage: type, real file signature, and size.
const { HttpError } = require("./http-error");

const SIGNATURES = {
  "image/png": (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) => b.length > 12 && b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP",
};

/** Returns the data URL untouched when it is a genuine, small-enough png/jpeg/webp; otherwise throws a 400 the seller can understand. */
function checkImageDataUrl(dataUrl, { maxBytes = 2 * 1024 * 1024, label = "Photo" } = {}) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw new HttpError(400, `${label} must be a PNG, JPG or WebP image.`);
  const bytes = Buffer.from(m[2], "base64");
  if (!SIGNATURES[m[1]](bytes)) throw new HttpError(400, `${label} isn't a valid ${m[1].split("/")[1].toUpperCase()} image.`);
  if (bytes.length > maxBytes) throw new HttpError(400, `${label} is too large. Please use a picture under ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  return dataUrl;
}
module.exports = { checkImageDataUrl };
