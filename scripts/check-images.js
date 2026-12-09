// Checks the Cloudinary settings: uploads a 1-pixel picture, then deletes it, and says exactly what went wrong if it can't.
// Run:  pnpm check-images
require("dotenv").config({ quiet: true });
const cloudinary = require("../src/shared/cloudinary");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const mask = (v) => (v ? `${v.length} characters` : "(missing)");

(async () => {
  console.log(`Node ${process.version}`);
  if (typeof fetch !== "function" || typeof FormData !== "function") {
    console.log("✗ This Node version is too old. Install Node 20 or newer from nodejs.org and try again.");
    process.exit(1);
  }
  console.log(`CLOUDINARY_CLOUD_NAME : ${process.env.CLOUDINARY_CLOUD_NAME ? JSON.stringify(process.env.CLOUDINARY_CLOUD_NAME) : "(missing)"}`);
  console.log(`CLOUDINARY_API_KEY    : ${mask(process.env.CLOUDINARY_API_KEY)}`);
  console.log(`CLOUDINARY_API_SECRET : ${mask(process.env.CLOUDINARY_API_SECRET)}`);
  if (!cloudinary.configured()) {
    console.log("✗ One or more settings are missing in .env (see the README, “Image storage”).");
    process.exit(1);
  }
  try {
    const up = await cloudinary.uploadImage(PNG, "check");
    console.log(`✓ Upload works: ${up.url}`);
    await cloudinary.deleteImage(up.publicId);
    console.log("✓ Delete works. Image storage is set up correctly.");
  } catch (e) {
    console.log(`✗ ${e.message}`);
    console.log("  Look just above for the line starting “[cloudinary]”: it shows the real reason.");
    console.log("  Common causes: a wrong cloud name (it is NOT your account email), a firewall/VPN/antivirus blocking api.cloudinary.com, or a wrong API secret.");
    process.exit(1);
  }
})();
