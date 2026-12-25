import crypto from "node:crypto";

export function createKeyBoxes() {
  return {
    open: () => ({ boxId: "", publicKey: crypto.createECDH("prime256v1").generateKeys("base64") }),
    unseal: () => "",
  };
}
