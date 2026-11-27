// Razorpay Checkout (ref: D10 config/security-headers.ts): script from checkout., modal iframe + API on api.,
// telemetry on lumberjack.
const RAZORPAY_CHECKOUT_ORIGIN = 'https://checkout.razorpay.com';
const RAZORPAY_API_ORIGIN = 'https://api.razorpay.com';

export function contentSecurityPolicyDirectives({
  isProduction,
  appUrl,
}: {
  isProduction: boolean;
  appUrl?: string;
}) {
  return {
    defaultSrc: ["'self'"],
    // Google Maps JS (onboarding Places search) loads from maps.googleapis.com / maps.gstatic.com.
    scriptSrc: [
      "'self'",
      "'unsafe-inline'",
      'https://maps.googleapis.com',
      'https://maps.gstatic.com',
      RAZORPAY_CHECKOUT_ORIGIN,
    ],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com'],
    connectSrc: [
      "'self'",
      appUrl || 'http://localhost:*',
      'https://maps.googleapis.com',
      'https://places.googleapis.com',
      RAZORPAY_API_ORIGIN,
      'https://lumberjack.razorpay.com',
    ],
    mediaSrc: ["'self'", 'blob:'],
    frameSrc: ["'self'", RAZORPAY_API_ORIGIN, RAZORPAY_CHECKOUT_ORIGIN],
    workerSrc: ["'self'", 'blob:'],
    // Helmet enables this by default, which rewrites relative assets to HTTPS
    // and breaks plain-HTTP local development.
    upgradeInsecureRequests: isProduction ? [] : null,
  };
}
