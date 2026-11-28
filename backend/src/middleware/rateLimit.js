import rateLimit from 'express-rate-limit';
import config from '../config/index.js';

export const generalLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  skip: () => process.env.NODE_ENV !== 'production',
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests, please try again later',
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Each auth endpoint gets its OWN limiter (and therefore its own counter).
// Previously one shared limiter covered register + login + verify-otp, so a
// couple of mistyped registration fields plus one wrong password locked a
// user out of signing in for 15 minutes. Many Kenyan mobile users also share
// a carrier-NAT IP address, so limits need some headroom.
function authAttemptLimiter(max, message) {
  return rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max,
    message: {
      success: false,
      error: { code: 'RATE_LIMIT_EXCEEDED', message },
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true, // only failed attempts count
  });
}

export const loginLimiter = authAttemptLimiter(
  10,
  'Too many failed sign-in attempts. Please wait 15 minutes and try again, or sign in with OTP.',
);

export const registerLimiter = authAttemptLimiter(
  10,
  'Too many registration attempts. Please wait 15 minutes and try again.',
);

export const verifyOtpLimiter = authAttemptLimiter(
  10,
  'Too many incorrect codes. Please wait 15 minutes and request a new OTP.',
);

export const otpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3, // 3 OTP requests per hour
  message: {
    success: false,
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many OTP requests, please try again later',
    },
  },
});
