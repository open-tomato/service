import { appendFileSync } from 'node:fs';
import process from 'node:process';

/** Set by the test that needs a migration to fail. */
const exitCode = Number(process.env.MIGRATE_EXIT_CODE ?? 0);

if (exitCode === 0) {
  appendFileSync('/app/data/migrations.txt', 'migrated\n');
  process.stdout.write(`${JSON.stringify({ msg: 'migrated' })}\n`);
} else {
  process.stderr.write('the migration failed\n');
}
process.exitCode = exitCode;
