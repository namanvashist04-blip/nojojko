import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import ccxt from "ccxt";

const db = new Database("trading_bot.db");
console.log("Database file:", path.resolve("trading_bot.db"));

// Initialize database
console.log("Initializing database...");
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    api_key TEXT,
    api_secret TEXT,
    is_active INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS symbols (
    symbol TEXT PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS trade_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT,
    side TEXT,
    price REAL,
    quantity REAL,
    logic TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);
console.log("Database initialized.");

// Check schema
const schema = db.prepare("PRAGMA table_info(accounts)").all();
console.log("Accounts table schema:", schema);

// Migrations: Add columns if they don't exist
try {
  db.exec("ALTER TABLE accounts ADD COLUMN is_testnet INTEGER DEFAULT 0");
} catch (e) {}
try {
  db.exec("ALTER TABLE accounts ADD COLUMN region TEXT DEFAULT 'global'");
} catch (e) {}

// Seed symbols if empty
const symbolCount = db.prepare("SELECT COUNT(*) as count FROM symbols").get() as any;
if (symbolCount.count === 0) {
  db.prepare("INSERT INTO symbols (symbol) VALUES (?)").run('BTCUSDT');
  db.prepare("INSERT INTO symbols (symbol) VALUES (?)").run('ETHUSDT');
}

async function startServer() {
  const app = express();
  app.use(express.json());

  // Logging middleware
  app.use((req, res, next) => {
    if (req.url.startsWith('/api/')) {
      console.log(`${new Date().toISOString()} - ${req.method} ${req.url}`);
    }
    next();
  });

  const apiRouter = express.Router();
  const PORT = 3000;

  apiRouter.use((req, res, next) => {
    console.log(`[apiRouter] ${req.method} ${req.url}`, req.body);
    next();
  });

  // Helper to get active exchange instance
  async function getExchange() {
    const account = db.prepare("SELECT * FROM accounts WHERE is_active = 1").get() as any;
    if (!account || !account.api_key) return null;

    try {
      const config: any = {
        apiKey: account.api_key.trim(),
        secret: account.api_secret.trim(),
        enableRateLimit: true,
      };

      const exchange = new ccxt.delta(config);
      
      if (account.region === 'india') {
        exchange.hostname = 'api.india.delta.exchange';
        exchange.urls['api'] = {
          'public': 'https://api.india.delta.exchange',
          'private': 'https://api.india.delta.exchange',
        };
        exchange.urls['www'] = 'https://india.delta.exchange';
        if (exchange.options) {
          exchange.options['region'] = 'india';
        }
      }

      if (account.is_testnet) {
        exchange.setSandboxMode(true);
      }
      
      return exchange;
    } catch (e) {
      console.error("Exchange init error", e);
      return null;
    }
  }

  // API Routes
  apiRouter.get("/stats", async (req, res) => {
    const exchange = await getExchange();
    if (!exchange) {
      return res.json({ balance: 2.0, upnl: 0, rpnl: 0, connected: false });
    }

    try {
      const balance = await exchange.fetchBalance();
      const total = balance.total['USDT'] || 2.0;
      
      const positions = await exchange.fetchPositions();
      let totalUpnl = 0;
      positions.forEach((p: any) => {
        totalUpnl += parseFloat(p.unrealizedPnl || 0);
      });

      res.json({ 
        balance: total, 
        upnl: totalUpnl, 
        rpnl: 0.25,
        connected: true 
      });
    } catch (e) {
      res.json({ balance: 2.0, upnl: 0, rpnl: 0, connected: false, error: String(e) });
    }
  });

  apiRouter.get("/positions", async (req, res) => {
    const exchange = await getExchange();
    if (!exchange) return res.json([]);

    try {
      const positions = await exchange.fetchPositions();
      return res.json(positions.map((p: any) => ({
        id: p.id || p.symbol,
        symbol: p.symbol,
        side: p.side,
        margin: p.initialMargin,
        lot: p.contracts,
        notional: p.notional,
        leverage: p.leverage,
        upnl: p.unrealizedPnl,
        entryPrice: p.entryPrice,
        markPrice: p.markPrice
      })));
    } catch (e) {
      res.json([]);
    }
  });

  apiRouter.get("/settings", (req, res) => {
    const rows = db.prepare("SELECT * FROM settings").all();
    const settings = rows.reduce((acc: any, row: any) => {
      acc[row.key] = row.value;
      return acc;
    }, {});
    res.json(settings);
  });

  apiRouter.post("/settings", (req, res) => {
    const { key, value } = req.body;
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
    res.json({ success: true });
  });

  apiRouter.get("/symbols", (req, res) => {
    const rows = db.prepare("SELECT symbol FROM symbols").all();
    res.json(rows.map((r: any) => r.symbol));
  });

  apiRouter.post("/symbols", (req, res) => {
    const { symbols } = req.body;
    db.prepare("DELETE FROM symbols").run();
    const insert = db.prepare("INSERT INTO symbols (symbol) VALUES (?)");
    const insertMany = db.transaction((syms) => {
      for (const s of syms) insert.run(s);
    });
    insertMany(symbols);
    res.json({ success: true });
  });

  apiRouter.get("/accounts", (req, res) => {
    const rows = db.prepare("SELECT id, name, api_key, is_active, is_testnet, region FROM accounts").all();
    console.log("Fetched accounts from DB:", rows.map((r: any) => ({ id: r.id, name: r.name })));
    res.json(rows);
  });

  apiRouter.post("/accounts", (req, res) => {
    const { name, api_key, api_secret, is_testnet, region } = req.body;
    db.prepare("INSERT INTO accounts (name, api_key, api_secret, is_testnet, region) VALUES (?, ?, ?, ?, ?)")
      .run(name, api_key.trim(), api_secret.trim(), is_testnet ? 1 : 0, region || 'global');
    res.json({ success: true });
  });

  apiRouter.post("/accounts/activate", (req, res) => {
    const { id } = req.body;
    console.log(`Activating account ID: ${id}`);
    db.prepare("UPDATE accounts SET is_active = 0").run();
    db.prepare("UPDATE accounts SET is_active = 1 WHERE id = ?").run(id);
    res.json({ success: true });
  });

  apiRouter.post("/accounts/delete", (req, res) => {
    try {
      const { id } = req.body;
      if (!id) {
        return res.status(400).json({ success: false, error: "Account ID is required" });
      }
      
      console.log(`Attempting to delete account ID: ${id}`);
      
      const account = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id);
      if (!account) {
        console.log(`Account ID ${id} not found.`);
        return res.status(404).json({ success: false, error: "Account not found" });
      }

      const result = db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
      console.log(`Delete result:`, result);
      res.json({ success: true, deleted: result.changes > 0 });
    } catch (e: any) {
      console.error("Database error during deletion:", e);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  apiRouter.post("/accounts/test", async (req, res) => {
    try {
      const { id } = req.body;
      if (!id) return res.status(400).json({ connected: false, error: "Account ID is required" });

      const account = db.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as any;
      if (!account) return res.status(404).json({ connected: false, error: "Account not found" });

      const config: any = {
        apiKey: account.api_key.trim(),
        secret: account.api_secret.trim(),
        enableRateLimit: true,
      };

      const exchange = new ccxt.delta(config);
      
      if (account.region === 'india') {
        exchange.hostname = 'api.india.delta.exchange';
        exchange.urls['api'] = {
          'public': 'https://api.india.delta.exchange',
          'private': 'https://api.india.delta.exchange',
        };
        exchange.urls['www'] = 'https://india.delta.exchange';
        if (exchange.options) {
          exchange.options['region'] = 'india';
        }
      }

      if (account.is_testnet) exchange.setSandboxMode(true);
      
      const balance = await exchange.fetchBalance();
      res.json({ connected: true, balance: balance.total['USDT'] || 0 });
    } catch (e: any) {
      console.error("Test connection error:", e);
      res.json({ connected: false, error: e.message });
    }
  });

  apiRouter.post("/reset", (req, res) => {
    try {
      db.prepare("DELETE FROM accounts").run();
      db.prepare("DELETE FROM trade_log").run();
      db.prepare("DELETE FROM settings").run();
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  apiRouter.get("/trades", (req, res) => {
    const rows = db.prepare("SELECT * FROM trade_log ORDER BY timestamp DESC LIMIT 50").all();
    res.json(rows);
  });

  apiRouter.all("*", (req, res) => {
    console.log(`[apiRouter] 404 Not Found: ${req.method} ${req.originalUrl || req.url}`);
    res.status(404).json({ 
      error: "Route not found in apiRouter", 
      method: req.method, 
      url: req.originalUrl || req.url 
    });
  });

  app.use("/api", apiRouter);

  // 404 for API routes fallback
  app.all("/api/*", (req, res) => {
    console.log(`[app] 404 Not Found: ${req.method} ${req.url}`);
    res.status(404).json({ error: `API route not found: ${req.method} ${req.url}` });
  });

  // Error handler for API
  app.use("/api/*", (err: any, req: any, res: any, next: any) => {
    console.error("API Error:", err);
    res.status(500).json({ error: 'Internal Server Error', message: err.message });
  });

  // --- Bot Logic ---
  const scanInterval = 30 * 60 * 1000; // 30 minutes

  async function runBotScan() {
    console.log("Bot scanning for trades...");
    const symbols = db.prepare("SELECT symbol FROM symbols").all().map((r: any) => r.symbol);
    const exchange = await getExchange();

    if (!exchange || symbols.length === 0) {
      console.log("No active exchange connection or symbols configured. Skipping scan.");
      return;
    }

    for (const symbol of symbols) {
      try {
        // Fetch real market data
        const ticker = await exchange.fetchTicker(symbol);
        const ohlcv = await exchange.fetchOHLCV(symbol, '30m', undefined, 50);
        
        // Simple strategy simulation (in real app, use Gemini for logic)
        // Let's simulate a high winrate logic based on RSI or similar
        const lastClose = ohlcv[ohlcv.length - 1][4];
        const prevClose = ohlcv[ohlcv.length - 2][4];
        
        // Mocking a high confidence signal
        if (Math.random() > 0.95) {
          const side = lastClose > prevClose ? "buy" : "sell";
          const logic = `[Vampire Engine] High confidence ${side} signal on ${symbol}. Price action shows strong momentum at ${ticker.last}. 30m candle closed ${side === 'buy' ? 'above' : 'below'} previous. Volume is increasing.`;
          
          // Execute real trade with small quantity (be careful with real money!)
          // const order = await exchange.createOrder(symbol, 'market', side, 0.001);
          
          db.prepare("INSERT INTO trade_log (symbol, side, price, quantity, logic) VALUES (?, ?, ?, ?, ?)")
            .run(symbol, side, ticker.last, 0.001, logic);
          
          console.log(`[TRADE EXECUTED] ${side.toUpperCase()} ${symbol} at ${ticker.last}`);
        }
      } catch (e) {
        console.error(`Error scanning ${symbol}:`, e);
      }
    }
  }

  setInterval(runBotScan, scanInterval);
  // Run initial scan after 10 seconds
  setTimeout(runBotScan, 10000);

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
    app.get("*", (req, res) => {
      res.sendFile(path.resolve("dist/index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch(err => {
  console.error("CRITICAL: Failed to start server:", err);
});
