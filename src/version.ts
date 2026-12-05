declare const HEARTH_VERSION: string | undefined;

/** Filled in by the build script; "dev" when run from source with tsx. */
export const VERSION: string = typeof HEARTH_VERSION === 'string' ? HEARTH_VERSION : 'dev';
