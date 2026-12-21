const { MongoClient } = require("mongodb");
const { createApiServer, createMongoStore } = require("../Backend/main");

let apiServerPromise;

async function initializeApiServer() {
  const uri = process.env.MONGODB_URI;
  if (!uri || uri.includes("<username>") || uri.includes("<password>") || uri.includes("<cluster-host>")) {
    throw new Error("MONGODB_URI is not configured.");
  }

  const client = new MongoClient(uri, {
    appName: "fieldnote-website-audit",
    serverSelectionTimeoutMS: 10_000,
  });
  await client.connect();
  const store = createMongoStore(client.db(process.env.MONGODB_DB || "fieldnote"));
  await store.initialize();
  return createApiServer(store);
}

module.exports = async function handler(request, response) {
  try {
    if (!apiServerPromise) {
      apiServerPromise = initializeApiServer().catch((error) => {
        apiServerPromise = null;
        throw error;
      });
    }
    const apiServer = await apiServerPromise;
    apiServer.emit("request", request, response);
  } catch (error) {
    console.error("Vercel API initialization failed:", error.message);
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ error: "API unavailable. Check server environment variables and MongoDB network access." }));
  }
};
