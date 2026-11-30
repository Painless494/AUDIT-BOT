// pnwSubscriptions.js
//
// A live connection to the Politics & War game's push feed (Pusher websocket).
// The game pushes an event the moment something changes, so we hear about it
// within about a second instead of waiting for a scheduled check.
//
// How the game's feed works (v3 API subscriptions):
//   1. Ask the API for a channel:  GET /subscriptions/v1/subscribe/<model>/<event>?api_key=...
//      It answers { channel: "private-encrypted-..." }.
//   2. Connect to Pusher and subscribe to that channel (Pusher asks the API's
//      auth endpoint for permission; pusher-js handles that and the decryption).
//   3. Events arrive as the data of the changed object(s).
//
// The game runs its OWN Pusher-compatible socket server (it is not on
// Pusher's hosted service), so we must point the client at that server's
// address. The values below can be overridden in .env if the game changes them:
//   PNW_PUSHER_KEY, PNW_PUSHER_HOST, PNW_PUSHER_PORT, PNW_PUSHER_AUTH_URL

const API_BASE = "https://api.politicsandwar.com/subscriptions/v1";
const PUSHER_KEY = process.env.PNW_PUSHER_KEY || "a22734a47847a64386c8";
const PUSHER_HOST = process.env.PNW_PUSHER_HOST || "socket.politicsandwar.com";
const PUSHER_PORT = Number(process.env.PNW_PUSHER_PORT) || 443;
// Required by the client library but ignored when a host is set.
const PUSHER_CLUSTER = process.env.PNW_PUSHER_CLUSTER || "mt1";
const AUTH_URL = process.env.PNW_PUSHER_AUTH_URL || `${API_BASE}/auth`;

// Events arrive as one object, an array, or { data: [...] } depending on the
// feed; this turns any of those into a plain list of objects.
function toObjects(data) {
  let value = data;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (Array.isArray(value)) return value.filter((v) => v && typeof v === "object");
  if (value && Array.isArray(value.data)) return value.data.filter((v) => v && typeof v === "object");
  if (value && typeof value === "object") return [value];
  return [];
}

async function fetchChannelName(model, event) {
  const apiKey = process.env.PNW_API_KEY;
  if (!apiKey) throw new Error("Missing PNW_API_KEY in your .env file.");
  const response = await fetch(`${API_BASE}/subscribe/${model}/${event}?api_key=${encodeURIComponent(apiKey)}`);
  let json = null;
  try { json = await response.json(); } catch { /* handled below */ }
  if (!response.ok || !json?.channel) {
    const detail = json?.error || json?.message || `HTTP ${response.status}`;
    throw new Error(`The game wouldn't give a ${model}/${event} channel: ${detail}`);
  }
  return json.channel;
}

// Opens the feed of "a nation changed" events. Returns a handle:
//   { isConnected(), close() }
// onObjects(list) is called with each batch of changed nations.
async function openNationUpdateStream({ onObjects, onStateChange }) {
  let Pusher;
  try {
    Pusher = require("pusher-js");
  } catch (error) {
    throw new Error("The pusher-js package isn't installed - run `npm install`.");
  }

  const channelName = await fetchChannelName("nation", "update");
  console.log(`[projectBuy] Opening live feed at ${PUSHER_HOST}:${PUSHER_PORT}...`);

  const pusher = new Pusher(PUSHER_KEY, {
    cluster: PUSHER_CLUSTER,
    wsHost: PUSHER_HOST,
    wssPort: PUSHER_PORT,
    wsPort: PUSHER_PORT,
    forceTLS: true,
    enabledTransports: ["ws", "wss"],
    disableStats: true,
    channelAuthorization: {
      endpoint: AUTH_URL,
      transport: "ajax",
      params: { api_key: process.env.PNW_API_KEY }
    }
  });

  let connected = false;
  pusher.connection.bind("state_change", ({ current }) => {
    connected = current === "connected";
    if (onStateChange) onStateChange(current);
  });
  pusher.connection.bind("error", (error) => {
    console.error("[projectBuy] Live connection error:", error?.error?.data?.message || error?.message || JSON.stringify(error));
  });

  const channel = pusher.subscribe(channelName);
  channel.bind("pusher:subscription_error", (status) => {
    console.error("[projectBuy] The game refused the live subscription:", JSON.stringify(status));
    if (onStateChange) onStateChange("subscription_error");
  });
  channel.bind_global((eventName, data) => {
    if (String(eventName).startsWith("pusher")) return; // Pusher's own housekeeping
    if (!/nation/i.test(String(eventName))) return;
    const objects = toObjects(data);
    if (objects.length > 0) onObjects(objects);
  });

  return {
    isConnected: () => connected,
    close: () => {
      try { pusher.disconnect(); } catch { /* already closed */ }
    }
  };
}

module.exports = { openNationUpdateStream, toObjects };
