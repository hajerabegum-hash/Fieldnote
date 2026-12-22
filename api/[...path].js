const { MongoClient } = require("mongodb");
const {
  createApiServer,
  createMongoStore,
  getPaymentMode,
  validateSkipCashConfiguration,
} = require("../Backend/main");

let apiServerPromise;

function getInitializationErrorMessage(error) {
  const message = String(error && error.message || "");
  if (/MONGODB_URI is not configured/i.test(message)) {
    return "Missing MONGODB_URI. Add it to the Vercel project's server environment variables, then redeploy.";
  }
  if (/bad auth|authentication failed/i.test(message)) {
    return "MongoDB rejected the credentials in MONGODB_URI. Verify the Atlas database username and password.";
  }
  if (/ENOTFOUND|querySrv|ETIMEDOUT|ECONN|server selection timed out/i.test(message)) {
    return "Vercel could not connect to MongoDB Atlas. Check the URI, cluster status, and Atlas Network Access settings.";
  }
  return "API initialization failed. Check the Vercel function logs and MongoDB server environment variables.";
}

async function initializeApiServer() {
  const uri = process.env.MONGODB_URI;
  if (!uri || uri.includes("<username>") || uri.includes("<password>") || uri.includes("<cluster-host>")) {
    throw new Error("MONGODB_URI is not configured.");
  }
  if (getPaymentMode() !== "mock") validateSkipCashConfiguration();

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
    response.end(JSON.stringify({ error: getInitializationErrorMessage(error) }));
  }
};
