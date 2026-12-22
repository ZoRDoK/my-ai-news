/** Изолированный Vite для спеков центра: у стенда нет API-прокси. */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import solid from 'vite-plugin-solid';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5181;

const server = await createServer({
  configFile: false,
  envDir: false,
  root: PROJECT,
  logLevel: 'warn',
  plugins: [solid(), {
    name: 'reject-unmocked-api',
    configureServer(vite) {
      vite.middlewares.use('/api', (_request, response) => {
        console.error('[isolated-vite] UNMOCKED API');
        response.writeHead(503).end('API не замокан');
      });
    },
  }],
  css: {
    postcss: {
      plugins: [
        tailwindcss({
          content: [resolve(PROJECT, 'index.html'), resolve(PROJECT, 'src/**/*.{ts,tsx}')],
          theme: { extend: {} },
          plugins: [],
        }),
        autoprefixer(),
      ],
    },
  },
  server: {
    host: '127.0.0.1',
    port: PORT,
    strictPort: true,
  },
});

await server.listen();
console.log(`[isolated-vite] http://127.0.0.1:${PORT}`);

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
