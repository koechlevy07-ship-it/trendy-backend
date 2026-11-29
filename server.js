require('dotenv').config();

const express = require('express');
const mongoose = require('mongoose');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const compression = require('compression');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 5000;

const requiredEnv = ['MONGODB_URI', 'JWT_SECRET'];
const missingEnv = requiredEnv.filter(key => !process.env[key]);
if (missingEnv.length) {
  console.error('[FATAL] Missing required environment variables:');
  missingEnv.forEach(key => console.error(`  - ${key}`));
  process.exit(1);
}
console.log('[INFO] Environment variables validated.');

app.use(helmet());

// Frontend origins may be supplied by the host (Render, cPanel/DirectAdmin, etc.).
// FRONTEND_URL / CLIENT_URL are optional so existing deployments keep working.
function configuredFrontendOrigins() {
  const values = [
    process.env.FRONTEND_URL,
    process.env.CLIENT_URL,
    process.env.NEXT_PUBLIC_FRONTEND_URL,
  ].filter(Boolean);

  const origins = [];
  for (const value of values) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) continue;

      origins.push(url.origin);

      // Accept both apex and www variants without inventing a wildcard rule.
      const bareHost = url.hostname.replace(/^www\./i, '');
      if (bareHost) {
        origins.push(`${url.protocol}//${bareHost}`);
        origins.push(`${url.protocol}//www.${bareHost}`);
      }
    } catch (error) {
      console.warn(`[WARN] Ignoring invalid frontend origin: ${value}`);
    }
  }

  return [...new Set(origins)];
}

const ALLOWED_ORIGINS = [
  ...configuredFrontendOrigins(),
  'https://trendywardrobe.co.ke',
  'https://www.trendywardrobe.co.ke',
  'https://trendy-frontend-ashen.vercel.app',
  /\.vercel\.app$/,
  /^http:\/\/localhost:\d+$/,
  /^http:\/\/127\.0\.0\.1:\d+$/,
];
app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    const allowed = ALLOWED_ORIGINS.some(pattern => {
      if (typeof pattern === 'string') return origin === pattern;
      return pattern.test(origin);
    });
    callback(null, allowed);
  },
  credentials: true,
}));

app.use(morgan('dev'));
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());
app.use(mongoSanitize());

const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000;
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX, 10) || 1200;
const RATE_LIMIT_AUTH_MAX = parseInt(process.env.RATE_LIMIT_AUTH_MAX, 10) || 2000;

const limiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX,
  message: { success: false, message: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const authLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_AUTH_MAX,
  message: { success: false, message: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', (req, res, next) => {
  if (req.headers.authorization) return authLimiter(req, res, next);
  return limiter(req, res, next);
});

app.get('/api/health', (req, res) => {
  const dbState = mongoose.connection.readyState;
  const dbStatus = ['disconnected', 'connected', 'connecting', 'disconnecting'][dbState] || 'unknown';
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    version: '1.0.0',
    database: dbStatus,
  });
});

app.get('/api/ready', (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  if (dbReady) {
    res.status(200).json({ ready: true, database: 'connected' });
  } else {
    res.status(503).json({ ready: false, database: 'disconnected' });
  }
});

console.log('[INFO] Connecting to MongoDB Atlas...');

mongoose
  .connect(process.env.MONGODB_URI, { maxPoolSize: 10 })
  .then(() => {
    console.log('[INFO] MongoDB Atlas connection established.');
    try {
      const { startScheduler } = require('./services/promoScheduler');
      startScheduler();
    } catch (e) {
      console.warn('[WARN] Promo scheduler failed to start:', e.message);
    }
  })
  .catch((err) => {
    console.error('[FATAL] MongoDB connection failed:', err.message);
    process.exit(1);
  });

mongoose.connection.on('error', (err) => {
  console.error('[ERROR] MongoDB connection error:', err.message);
});
mongoose.connection.on('disconnected', () => {
  console.warn('[WARN] MongoDB disconnected.');
});

const routesPath = path.join(__dirname, 'routes');
const mountLog = [];
if (fs.existsSync(routesPath)) {
  const routeFiles = fs.readdirSync(routesPath).filter(f => f.endsWith('.js'));
  console.log(`[INFO] Mounting ${routeFiles.length} route files...`);

  const pluralAliases = { category: 'categories' };
  const mounted = {};

  routeFiles.forEach(file => {
    try {
      const routeModule = require(path.join(routesPath, file));
      let basePath = file.replace(/\.routes\.js$/i, '').replace(/\.js$/i, '');
      const mount = (mod, base) => {
        if (typeof mod === 'function' && mod.name === 'router') {
          app.use(`/api/${base}`, mod);
        } else if (typeof mod === 'function') {
          const r = mod();
          app.use(`/api/${base}`, r && typeof r.use === 'function' ? r : mod);
        } else if (mod && typeof mod === 'object' && mod.router) {
          app.use(`/api/${base}`, mod.router);
        } else {
          app.use(`/api/${base}`, mod);
        }
      };
      mount(routeModule, basePath);
      mounted[basePath] = true;
      const plural = pluralAliases[basePath] || (basePath + 's');
      if (!mounted[plural]) {
        try { mount(routeModule, plural); } catch (e) { /* ignore */ }
        mounted[plural] = true;
      }
      console.log(`  ✓ /api/${basePath} (+/${plural}) <- ${file}`);
      mountLog.push(`✓ /api/${basePath} <- ${file}`);
    } catch (err) {
      console.error(`  ✗ Failed to mount ${file}:`, err.message);
      mountLog.push(`✗ ${file}: ${err.message}`);
    }
  });
}

app.get('/api/__diag', (req, res) => {
  const deps = ['qrcode', 'escape-string-regexp'];
  const resolvable = {};
  deps.forEach(d => { try { resolvable[d] = require.resolve(d); } catch (e) { resolvable[d] = 'NOT INSTALLED'; } });
  res.json({
    success: true,
    node: process.version,
    cwd: process.cwd(),
    dirname: __dirname,
    routesDir: routesPath,
    routesDirExists: fs.existsSync(routesPath),
    mounted: mountLog,
    deps: resolvable
  });
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: `Route ${req.method} ${req.originalUrl} not found` });
});

app.use((err, req, res, next) => {
  console.error('[ERROR] Unhandled exception:', err.stack || err);
  const status = err.status || err.statusCode || 500;
  const response = { success: false, message: err.message || 'Internal server error' };
  if (process.env.NODE_ENV === 'development') {
    response.stack = err.stack;
  }
  res.status(status).json(response);
});

app.listen(PORT, () => {
  console.log(`[INFO] Server listening on port ${PORT}`);
  console.log(`[INFO] Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log('[INFO] Trendy Wardrobe backend is ready.');
});

const gracefulShutdown = (signal) => {
  console.log(`[INFO] ${signal} received. Closing server and MongoDB...`);
  mongoose.connection.close(() => {
    console.log('[INFO] MongoDB connection closed.');
    process.exit(0);
  });
};
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error('[FATAL] Unhandled Rejection:', err.stack || err);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err.stack || err);
  process.exit(1);
});

module.exports = app;
