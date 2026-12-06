declare const VESPER_VERSION: string | undefined;

/** Filled in by the build script; "dev" when run from source with tsx. */
export const VERSION: string = typeof VESPER_VERSION === 'string' ? VESPER_VERSION : 'dev';
