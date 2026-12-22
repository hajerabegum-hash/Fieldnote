const fs = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");

function getBackendEnvPaths(backendDirectory = __dirname) {
  const backendPath = path.resolve(backendDirectory);
  const projectPath = path.resolve(backendPath, "..");
  return [
    path.join(projectPath, ".env"),
    path.join(backendPath, ".env"),
  ];
}

function loadBackendEnvironment(backendDirectory = __dirname, environment = process.env) {
  const loadedPaths = [];
  for (const envPath of getBackendEnvPaths(backendDirectory)) {
    if (!fs.existsSync(envPath)) continue;
    const result = dotenv.config({
      path: envPath,
      processEnv: environment,
      override: false,
      quiet: true,
    });
    if (result.error) {
      throw new Error("Could not load a backend environment file.");
    }
    loadedPaths.push(envPath);
  }
  return loadedPaths;
}

module.exports = {
  getBackendEnvPaths,
  loadBackendEnvironment,
};
