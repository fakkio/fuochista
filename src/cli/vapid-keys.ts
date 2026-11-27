import { generateVAPIDKeys } from "web-push";

// Prints a fresh VAPID key pair for the environment. Generate it once per installation.
const { publicKey, privateKey } = generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
