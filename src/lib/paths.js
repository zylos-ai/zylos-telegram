import path from 'node:path';

export const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
export const DATA_DIR = path.join(ZYLOS_DIR, 'components', 'telegram');
export const ENV_FILE = path.join(ZYLOS_DIR, '.env');
