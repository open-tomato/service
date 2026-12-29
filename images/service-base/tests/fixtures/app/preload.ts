import { appendFileSync } from 'node:fs';
import process from 'node:process';

// Names each script it is loaded into, so that a monitor that loads it shows.
appendFileSync('/app/data/preloaded.txt', `${process.argv[1]}\n`);
