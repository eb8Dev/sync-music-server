/**
 * Sends notifications to phones. `tag` replaces the last one with the same tag, so a party only
 * ever takes up one line. Resolves to false when the address no longer exists.
 */
function createPush(messaging) {
  if (!messaging) return async () => true;
  return async ({ token, title, body, tag, channel, code, quiet = false }) => {
    try {
      await messaging.send({
        token,
        notification: { title, body },
        data: { code: code || "" },
        android: {
          priority: "high",
          ttl: 60 * 60 * 1000,
          collapseKey: tag,
          notification: { tag, channelId: channel, color: "#FF5C97", icon: "ic_notification", ...(quiet ? { priority: "low" } : {}) },
        },
      });
      return true;
    } catch (e) {
      if (e.code === "messaging/registration-token-not-registered" || e.code === "messaging/invalid-registration-token") return false;
      console.error("push failed:", e.code || e.message);
      return true;
    }
  };
}
module.exports = { createPush };
