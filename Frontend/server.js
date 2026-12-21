const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

function loadEnvFile() {
  const filePath = path.join(__dirname, "..", ".env");
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

loadEnvFile();
const PORT = Number(process.env.FRONTEND_PORT || 5173);
const API_PORT = Number(process.env.API_PORT || 3001);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535 || !Number.isInteger(API_PORT) || API_PORT < 1 || API_PORT > 65535) {
  throw new Error("FRONTEND_PORT and API_PORT must be valid TCP ports.");
}
const files = {
  "/": { path: path.join(__dirname, "index.html"), type: "text/html; charset=utf-8" },
  "/app.js": { path: path.join(__dirname, "app.js"), type: "text/javascript; charset=utf-8" },
};

const server = http.createServer((request, response) => {
  const file = files[new URL(request.url, "http://localhost").pathname];
  if (!file) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }
  response.writeHead(200, {
    "Content-Type": file.type,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'self' https://cdn.tailwindcss.com https://fonts.googleapis.com https://fonts.gstatic.com; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' http://localhost:${API_PORT} http://127.0.0.1:${API_PORT}; img-src 'self' data:`,
  });
  if (file.type.startsWith("text/html")) {
    const html = fs.readFileSync(file.path, "utf8")
      .replace('content="http://localhost:3001/api"', `content="http://localhost:${API_PORT}/api"`);
    response.end(html);
    return;
  }
  fs.createReadStream(file.path).pipe(response);
});

server.listen(PORT, () => console.log(`Frontend listening on http://localhost:${PORT}`));
