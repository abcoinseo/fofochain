const http = require("http");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 10000);
const RPC_PORT = 8545;
const DATA_ROOT = process.env.DATA_ROOT || "/var/data";
const NETWORK_DIR = path.join(DATA_ROOT, "network");
const NODE_DATA = path.join(DATA_ROOT, "node");
const GENESIS = path.join(NETWORK_DIR, "genesis.json");
const BESU = process.env.BESU_BIN || "/opt/besu/bin/besu";

let besu = null;
let ready = false;
let startupError = null;

function ensureNetwork() {
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  fs.mkdirSync(NODE_DATA, { recursive: true });

  if (fs.existsSync(GENESIS) && fs.existsSync(path.join(NODE_DATA, "key"))) {
    console.log("Using existing FOFO Chain data.");
    return;
  }

  console.log("Generating a new single-validator QBFT test network...");
  fs.rmSync(NETWORK_DIR, { recursive: true, force: true });

  const result = spawnSync(BESU, [
    "operator",
    "generate-blockchain-config",
    "--config-file=/app/qbftConfigFile.json",
    `--to=${NETWORK_DIR}`,
    "--private-key-file-name=key",
    "--public-key-file-name=key.pub"
  ], { stdio: "inherit" });

  if (result.status !== 0) {
    throw new Error(`Besu network generation failed with exit code ${result.status}`);
  }

  const keysDir = path.join(NETWORK_DIR, "keys");
  const validatorDirs = fs.readdirSync(keysDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory());

  if (validatorDirs.length !== 1) {
    throw new Error(`Expected exactly 1 validator, found ${validatorDirs.length}`);
  }

  const validatorDir = path.join(keysDir, validatorDirs[0].name);
  fs.copyFileSync(path.join(validatorDir, "key"), path.join(NODE_DATA, "key"));
  fs.copyFileSync(path.join(validatorDir, "key.pub"), path.join(NODE_DATA, "key.pub"));
  console.log(`Validator created: ${validatorDirs[0].name}`);
}

function startBesu() {
  besu = spawn(BESU, [
    `--data-path=${NODE_DATA}`,
    `--genesis-file=${GENESIS}`,
    "--profile=ENTERPRISE",
    "--rpc-http-enabled=true",
    "--rpc-http-host=127.0.0.1",
    `--rpc-http-port=${RPC_PORT}`,
    "--rpc-http-api=ETH,NET,WEB3",
    "--host-allowlist=localhost,127.0.0.1",
    "--rpc-http-cors-origins=none",
    "--p2p-enabled=false",
    "--min-gas-price=0"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  besu.stdout.on("data", data => {
    const line = data.toString();
    process.stdout.write(`[besu] ${line}`);
    if (line.includes("Ethereum main loop is up")) ready = true;
  });

  besu.stderr.on("data", data => process.stderr.write(`[besu] ${data}`));

  besu.on("exit", (code, signal) => {
    ready = false;
    startupError = `Besu exited: code=${code}, signal=${signal}`;
    console.error(startupError);
  });
}

function rpcRequest(body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: RPC_PORT,
      path: "/",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body)
      },
      timeout: 30000
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode || 502,
        body: Buffer.concat(chunks)
      }));
    });
    req.on("timeout", () => req.destroy(new Error("RPC timeout")));
    req.on("error", reject);
    req.end(body);
  });
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      name: "FOFO Test Chain",
      chainId: 7070,
      chainIdHex: "0x1B9E",
      nativeCurrency: { name: "FOFO", symbol: "FOFO", decimals: 18 },
      fundedAddress: "0x6BEA511a18558742E7896e7316dC88a886B56aC7",
      genesisAllocation: "1000000000 FOFO",
      rpcPath: "/rpc",
      status: ready ? "ready" : "starting",
      error: startupError
    }, null, 2));
  }

  if (req.method === "POST" && (req.url === "/rpc" || req.url === "/")) {
    const chunks = [];
    let size = 0;

    req.on("data", chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) req.destroy();
      else chunks.push(chunk);
    });

    req.on("end", async () => {
      if (!ready) {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "FOFO Chain is still starting" }));
      }

      try {
        const body = Buffer.concat(chunks);
        JSON.parse(body.toString("utf8"));
        const upstream = await rpcRequest(body);
        res.writeHead(upstream.status, { "content-type": "application/json" });
        res.end(upstream.body);
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error.message }));
      }
    });
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down...`);
  if (besu && !besu.killed) besu.kill("SIGTERM");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

try {
  ensureNetwork();
  startBesu();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`FOFO gateway listening on 0.0.0.0:${PORT}`);
  });
} catch (error) {
  startupError = error.stack || error.message;
  console.error(startupError);
  process.exit(1);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
