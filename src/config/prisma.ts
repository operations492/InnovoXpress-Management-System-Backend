import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { env } from './env.js';

// Prisma 7 uses a driver adapter (node-postgres) instead of a schema `url`.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient(): PrismaClient {
  // Supabase's pooler starts every session with extra_float_digits = 0, which rounds each Float
  // column to 15 significant digits on the way out. A pin dragged on the map keeps 17, so it read
  // back as a different number and every exact-match guard on a pin (storing the billable
  // distance) silently matched no row. The pooler drops a startup `options` parameter, so this is
  // sent as a command, and pg awaits onConnect before the connection serves its first query.
  const adapter = new PrismaPg({
    connectionString: env.DATABASE_URL,
    onConnect: async (client) => {
      await client.query('SET extra_float_digits = 3');
    },
  });
  return new PrismaClient({
    adapter,
    log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}
