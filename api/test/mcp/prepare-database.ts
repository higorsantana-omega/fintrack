import { execSync } from 'child_process';
import { randomBytes } from 'crypto';

export default function prepareDatabase() {
  // Checked before anything loads api/.env, which points to a real database.
  const url = process.env.DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith('_test')) {
    throw new Error(
      'Set DATABASE_URL to a database whose name ends in _test: the suites write to it.',
    );
  }

  process.env.JWT_SECRET ??= randomBytes(32).toString('hex');
  execSync('npx prisma migrate deploy', { stdio: 'inherit' });
}
