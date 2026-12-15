import dotenv from 'dotenv';
dotenv.config();

import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServerApp } from './server/app.ts';
import { shouldRunBackgroundNotificationDispatcher } from './server/notifications/notificationDispatchConfig.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT =
  process.env.PORT && process.env.PORT !== process.env.NGINX_PORT
    ? Number(process.env.PORT)
    : Number(process.env.DEFAULT_APP_PORT) || 3000;

async function startServer() {
  let runDueNotifications: ((now?: Date) => Promise<unknown>) | null = null;
  const app = createServerApp({
    onNotificationProcessorReady: (fn) => {
      runDueNotifications = fn;
    },
  });
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createServerAppVite(createServerApp, createViteServer);
    app.use(vite);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/') || req.path === '/api') {
        res.status(404).json({
          error: `API endpoint not found: ${req.method} ${req.originalUrl}`,
          code: 'not_found',
        });
        return;
      }

      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found. Run npm run build first.');
      }
    });
  }

  // Final safety net error handler so API requests never emit Express default HTML
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (req.path.startsWith('/api/') || req.path === '/api') {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unexpected server error.',
        code: 'server_error',
      });
      return;
    }
    res.status(500).send('Internal server error.');
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PaceFlow server listening on http://0.0.0.0:${PORT}`);

    if (!shouldRunBackgroundNotificationDispatcher(process.env, isProd)) {
      console.warn(
        '[Notifications] Background dispatch disabled: production requires an explicit single-instance acknowledgement until shared dispatch claims are available.'
      );
      return;
    }

    // Poll due notifications every 30s on the verified single-instance runtime.
    setInterval(() => {
      if (runDueNotifications) {
        void runDueNotifications().catch((err) => {
          console.warn('[Notifications] Background dispatch tick error:', err);
        });
      }
    }, 30000);
  });
}

// Keep Vite middleware loading isolated from the production bundle path.
async function createServerAppVite(
  _createServerApp: typeof createServerApp,
  createViteServer: typeof import('vite').createServer
) {
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'spa',
  });
  return vite.middlewares;
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
