/**
 * Deployment environment, independent of NODE_ENV (staging runs NODE_ENV=production builds).
 * APP_ENV=staging|production; unset → "production" for production builds, "development" otherwise.
 */
export type AppEnv = 'development' | 'staging' | 'production';

export function getAppEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  const value = env.APP_ENV?.trim().toLowerCase();
  if (value === 'staging' || value === 'production' || value === 'development') return value;
  return env.NODE_ENV === 'production' ? 'production' : 'development';
}
