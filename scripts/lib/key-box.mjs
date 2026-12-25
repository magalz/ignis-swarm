import crypto from "node:crypto";

const CURVE = "prime256v1";
const INFO = "ignis-panel-key/1";
const POINT_BYTES = 65;
const UNCOMPRESSED = 4;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_TEXT_BYTES = 512;
const FAILED = "The key could not be read. Type it again.";

function decode(text) {
  if (typeof text !== "string") throw new Error(FAILED);
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw new Error(FAILED);
  return bytes;
}

function decrypt({ ecdh, label, boxId, panelKey, iv, data }) {
  const panelPoint = decode(panelKey);
  const nonce = decode(iv);
  const sealed = decode(data);
  const textBytes = sealed.length - TAG_BYTES;
  if (panelPoint.length !== POINT_BYTES || panelPoint[0] !== UNCOMPRESSED) throw new Error(FAILED);
  if (nonce.length !== IV_BYTES || textBytes < 0 || textBytes > MAX_TEXT_BYTES) throw new Error(FAILED);
  const salt = Buffer.concat([ecdh.getPublicKey(), panelPoint]);
  const key = Buffer.from(crypto.hkdfSync("sha256", ecdh.computeSecret(panelPoint), salt, INFO, 32));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(`${boxId}|${label}`, "utf8"));
  decipher.setAuthTag(sealed.subarray(textBytes));
  return Buffer.concat([decipher.update(sealed.subarray(0, textBytes)), decipher.final()]).toString("utf8");
}

export function createKeyBoxes({ now = Date.now, ttlMs = 300_000, limit = 8 } = {}) {
  const boxes = new Map();
  return {
    open(label) {
      const ecdh = crypto.createECDH(CURVE);
      const publicKey = ecdh.generateKeys("base64");
      const boxId = crypto.randomBytes(16).toString("hex");
      boxes.set(boxId, { ecdh, label, expiresAt: now() + ttlMs });
      if (boxes.size > limit) boxes.delete(boxes.keys().next().value);
      return { boxId, publicKey };
    },
    unseal({ label, boxId, panelKey, iv, data }) {
      const box = boxes.get(boxId);
      boxes.delete(boxId);
      if (!box || box.label !== label || now() >= box.expiresAt) throw new Error(FAILED);
      try {
        return decrypt({ ecdh: box.ecdh, label, boxId, panelKey, iv, data });
      } catch {
        throw new Error(FAILED);
      }
    },
  };
}
