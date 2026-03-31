const config = require("./config");

class SseHub {
  constructor() {
    this.clients = new Set();
  }

  addClient(res) {
    this.clients.add(res);
  }

  removeClient(res) {
    this.clients.delete(res);
  }

  broadcast(eventName, payload) {
    const message = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      client.write(message);
    }
  }

  clientCount() {
    return this.clients.size;
  }
}

async function startPubSubBridge(redisClient, sseHub) {
  const subscriber = redisClient.duplicate();
  await subscriber.connect();
  await subscriber.subscribe(config.sseChannel, (rawMessage) => {
    try {
      const parsed = JSON.parse(rawMessage);
      const eventName = parsed.event || "message";
      const data = parsed.data || parsed;
      sseHub.broadcast(eventName, data);
    } catch (error) {
      sseHub.broadcast("message", { raw: rawMessage });
    }
  });

  return subscriber;
}

module.exports = {
  SseHub,
  startPubSubBridge
};