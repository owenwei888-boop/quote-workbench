import { fileURLToPath } from 'node:url';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
  dbCredentials: {
    url: fileURLToPath(new URL('../../data/app.db', import.meta.url)),
  },
  strict: true,
  verbose: true,
});
