/**
 * The password a new driver gets when nobody typed one. `users.defaultPassword` marks
 * the logins that still have it (also in prisma/sql/inHouseDrivers.sql).
 */
export const DEFAULT_DRIVER_PASSWORD = 'test1234';

/**
 * Drivers in one import request. It bounds one request, not one file, which the
 * console sends in parts: every new driver is a call to Supabase Auth.
 */
export const MAX_DRIVER_IMPORT_ROWS = 100;
