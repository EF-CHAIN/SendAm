/**
 * Returns true only when running in Vite dev mode with VITE_USE_MSW === 'true'.
 * Mock mode is never active in production builds.
 */
export function isMockMode(env = import.meta.env) {
  return Boolean(env?.DEV && env?.VITE_USE_MSW === 'true');
}
