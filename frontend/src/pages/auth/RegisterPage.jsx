import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { AlertTriangle, Building2, CheckCircle, Phone } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Alert, AlertDescription } from '@/components/ui/Alert';
import { Spinner } from '@/components/ui/Spinner';
import { authAPI, userAPI } from '@/lib/api';
import useAuthStore from '@/store/useAuthStore';
import { cn, normalizePhone } from '@/lib/utils';

const FIELD_ORDER = ['full_name', 'phone', 'email', 'password', 'confirm_password', 'terms'];
const INPUT_CLASS = 'bg-white border-0 text-foreground placeholder:text-muted-foreground';
const INPUT_ERROR_CLASS = 'ring-4 ring-red-600 ring-offset-0';

const BENEFITS = [
  { title: 'Free Directory Listing', desc: 'Your business appears in search results at no cost' },
  { title: 'Reach More Customers', desc: 'Connect with people actively looking for your services' },
  { title: 'Easy to Manage', desc: 'Update your business info anytime from your phone' },
  { title: 'Boost with Promotions', desc: 'Optional paid features to stand out even more' },
];

export default function RegisterPage() {
  const navigate = useNavigate();
  const { setAuth } = useAuthStore();
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const errorBannerRef = useRef(null);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendCountdown, setResendCountdown] = useState(0);
  const [step, setStep] = useState('register'); // 'register' | 'verify'
  const [registeredPhone, setRegisteredPhone] = useState('');

  const { register, handleSubmit, watch, formState: { errors, submitCount } } = useForm();
  const { register: registerOtp, handleSubmit: handleSubmitOtp, formState: { errors: otpErrors } } = useForm();

  const password = watch('password');

  useEffect(() => {
    if (resendCountdown <= 0) return undefined;

    const timerId = window.setTimeout(() => {
      setResendCountdown((seconds) => Math.max(seconds - 1, 0));
    }, 1000);

    return () => window.clearTimeout(timerId);
  }, [resendCountdown]);

  const startResendCountdown = () => {
    setResendCountdown(60);
  };

  // Bring the big error banner into view whenever a server error appears —
  // on a phone the top of the form is usually scrolled off-screen.
  useEffect(() => {
    if (error && step === 'register') {
      errorBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [error, step]);

  const fieldErrors = FIELD_ORDER
    .filter((name) => errors[name])
    .map((name) => errors[name].message);
  const showErrorBanner = !!error || (submitCount > 0 && fieldErrors.length > 0);

  const onSubmit = async (data) => {
    setError('');
    setErrorCode('');
    setMessage('');
    setLoading(true);
    try {
      const cleanPhone = normalizePhone(data.phone);
      const response = await authAPI.register({
        full_name: data.full_name.trim(),
        phone: cleanPhone,
        email: data.email?.trim() || undefined,
        password: data.password,
        terms_version: '1.0',
        privacy_version: '1.0',
      });
      setRegisteredPhone(cleanPhone);
      if (response.data?.data?.otp_sent === false) {
        // Account exists now, but the SMS failed — let them resend straight away.
        setMessage('Your account was created, but we could not send the SMS code. Please tap "Resend OTP".');
      } else {
        setMessage('OTP sent. Please check your phone.');
        startResendCountdown();
      }
      setStep('verify');
    } catch (err) {
      const apiError = err.response?.data?.error;
      setErrorCode(apiError?.code || '');
      setError(
        apiError?.message
          || (err.response
            ? 'Registration failed. Please try again.'
            : 'Could not reach Tafuta. Please check your internet connection and try again.'),
      );
    } finally {
      setLoading(false);
    }
  };

  const onResendOtp = async () => {
    setError('');
    setMessage('');
    setResending(true);
    try {
      await authAPI.requestOTP({ identifier: registeredPhone });
      setMessage('A new OTP has been sent to your phone.');
      startResendCountdown();
    } catch (err) {
      setError(err.response?.data?.error?.message || 'Failed to resend OTP. Please try again.');
    } finally {
      setResending(false);
    }
  };

  const onVerifyOtp = async (data) => {
    setError('');
    setMessage('');
    setLoading(true);
    try {
      const response = await authAPI.verifyOTP({ identifier: registeredPhone, otp: data.otp });
      const { token } = response.data.data;
      localStorage.setItem('token', token);
      const userResponse = await userAPI.getProfile();
      setAuth(userResponse.data.data, token);
      navigate('/dashboard');
    } catch (err) {
      setError(err.response?.data?.error?.message || 'OTP verification failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  // ── OTP Step ──────────────────────────────────────────────────────────────
  if (step === 'verify') {
    return (
      <div className="max-w-lg mx-auto px-4 py-8">
        <div className="text-center mb-8">
          <div className="w-16 h-16 bg-primary/10 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <Phone className="w-8 h-8 text-primary" />
          </div>
          <h2 className="text-2xl font-extrabold text-foreground mb-2">Verify Your Phone</h2>
          <p className="text-sm text-muted-foreground">
            Enter the OTP sent to{' '}
            <span className="font-semibold text-foreground">{registeredPhone}</span>
          </p>
        </div>

        {error && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {message && (
          <Alert className="mb-4">
            <AlertDescription>{message}</AlertDescription>
          </Alert>
        )}

        <div className="bg-card border border-border/40 rounded-xl p-6">
          <form onSubmit={handleSubmitOtp(onVerifyOtp)} className="space-y-4">
            <div>
              <label className="text-sm font-semibold mb-1.5 block">OTP Code</label>
              <Input
                type="text"
                placeholder="Enter OTP"
                inputMode="numeric"
                className="text-center text-xl tracking-widest"
                {...registerOtp('otp', {
                  required: 'OTP is required',
                  pattern: { value: /^\d+$/, message: 'OTP must contain digits only' },
                })}
              />
              {otpErrors.otp && (
                <p className="text-xs text-destructive mt-1">{otpErrors.otp.message}</p>
              )}
            </div>

            <Button type="submit" className="w-full" disabled={loading}>
              {loading && <Spinner size="sm" className="mr-2" />}
              Verify & Continue
            </Button>

            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={onResendOtp}
              disabled={loading || resending || resendCountdown > 0}
            >
              {resending && <Spinner size="sm" className="mr-2" />}
              {resendCountdown > 0 ? `Resend OTP in ${resendCountdown}s` : 'Resend OTP'}
            </Button>
          </form>
        </div>

        <button
          onClick={() => { setStep('register'); setError(''); setMessage(''); setResendCountdown(0); }}
          className="w-full mt-4 text-sm text-muted-foreground hover:text-foreground transition-colors text-center"
        >
          ← Back to registration
        </button>
      </div>
    );
  }

  // ── Registration Step ─────────────────────────────────────────────────────
  return (
    <div className="max-w-lg mx-auto px-4 py-8">

      {/* Hero */}
      <div className="text-center mb-8">
        <div className="w-16 h-16 bg-primary/10 rounded-2xl flex items-center justify-center mx-auto mb-4">
          <Building2 className="w-8 h-8 text-primary" />
        </div>
        <h2 className="text-2xl font-extrabold text-foreground mb-2">
          Get Your Business Noticed
        </h2>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Join hundreds of businesses across Kenya. Listing is always free.
        </p>
      </div>

      {/* Benefit Cards */}
      <div className="space-y-3 mb-8">
        {BENEFITS.map((item) => (
          <div
            key={item.title}
            className="flex items-start gap-3 p-4 rounded-lg bg-card border border-border/40"
          >
            <CheckCircle className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-bold text-foreground">{item.title}</p>
              <p className="text-xs text-muted-foreground mt-0.5">{item.desc}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Registration Form — orange card */}
      <div className="bg-primary rounded-xl p-6">
        <h3 className="text-lg font-bold text-white mb-1">Create Your Account</h3>
        <p className="text-xs text-white/70 mb-5">
          Already have an account?{' '}
          <Link to="/login" className="text-white font-semibold underline hover:text-white/80">
            Sign in
          </Link>
        </p>

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <div>
            <label className="text-sm font-semibold text-white mb-1.5 block">Full Name</label>
            <Input
              type="text"
              placeholder="Jane Wambua"
              className={cn(INPUT_CLASS, errors.full_name && INPUT_ERROR_CLASS)}
              aria-invalid={!!errors.full_name}
              {...register('full_name', {
                validate: value => {
                  const t = value?.trim() || '';
                  if (!t) return 'Please enter your full name';
                  if (t.length < 2) return 'Name must be at least 2 characters';
                  return true;
                },
              })}
            />
            {errors.full_name && (
              <p className="text-xs text-white font-semibold mt-1">⚠ {errors.full_name.message}</p>
            )}
          </div>

          <div>
            <label className="text-sm font-semibold text-white mb-1.5 block">Phone Number</label>
            <Input
              type="tel"
              placeholder="0712 345 678"
              className={cn(INPUT_CLASS, errors.phone && INPUT_ERROR_CLASS)}
              aria-invalid={!!errors.phone}
              {...register('phone', {
                validate: value => {
                  const raw = value?.trim() || '';
                  if (!raw) return 'Please enter your phone number';
                  if (!/^\+(?:254|1)\d{5,18}$/.test(normalizePhone(raw)))
                    return 'Enter a valid phone number, e.g. 0712 345 678 or +254 712 345 678';
                  return true;
                },
              })}
            />
            {errors.phone ? (
              <p className="text-xs text-white font-semibold mt-1">⚠ {errors.phone.message}</p>
            ) : (
              <p className="text-xs text-white/60 mt-1">
                e.g. 0712 345 678 or +254 712 345 678
              </p>
            )}
          </div>

          <div>
            <label className="text-sm font-semibold text-white mb-1.5 block">
              Email <span className="font-normal text-white/60">(optional)</span>
            </label>
            <Input
              type="email"
              placeholder="jane@example.com"
              className={cn(INPUT_CLASS, errors.email && INPUT_ERROR_CLASS)}
              aria-invalid={!!errors.email}
              {...register('email', {
                validate: value => {
                  const t = value?.trim() || '';
                  if (!t) return true;
                  if (!/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(t))
                    return 'Please enter a valid email address';
                  return true;
                },
              })}
            />
            {errors.email && (
              <p className="text-xs text-white font-semibold mt-1">⚠ {errors.email.message}</p>
            )}
          </div>

          <div>
            <label className="text-sm font-semibold text-white mb-1.5 block">Password</label>
            <Input
              type="password"
              placeholder="At least 8 characters"
              className={cn(INPUT_CLASS, errors.password && INPUT_ERROR_CLASS)}
              aria-invalid={!!errors.password}
              {...register('password', {
                validate: value => {
                  if (!value) return 'Please create a password';
                  if (value.length < 8) return 'Password must be at least 8 characters';
                  return true;
                },
              })}
            />
            {errors.password && (
              <p className="text-xs text-white font-semibold mt-1">⚠ {errors.password.message}</p>
            )}
          </div>

          <div>
            <label className="text-sm font-semibold text-white mb-1.5 block">Confirm Password</label>
            <Input
              type="password"
              placeholder="Repeat your password"
              className={cn(INPUT_CLASS, errors.confirm_password && INPUT_ERROR_CLASS)}
              aria-invalid={!!errors.confirm_password}
              {...register('confirm_password', {
                validate: value => {
                  if (!value) return 'Please confirm your password';
                  if (value !== password) return 'Passwords do not match';
                  return true;
                },
              })}
            />
            {errors.confirm_password && (
              <p className="text-xs text-white font-semibold mt-1">⚠ {errors.confirm_password.message}</p>
            )}
          </div>

          <div className="flex items-start gap-2.5 pt-1">
            <input
              type="checkbox"
              id="terms"
              className="mt-0.5 h-4 w-4 rounded border-white/40 accent-white cursor-pointer"
              {...register('terms', { required: 'You must accept the terms to continue' })}
            />
            <label htmlFor="terms" className="text-xs text-white/80 leading-relaxed cursor-pointer">
              I agree to the{' '}
              <a href="#" className="text-white font-semibold underline hover:text-white/80">Terms of Service</a>
              {' '}and{' '}
              <a href="#" className="text-white font-semibold underline hover:text-white/80">Privacy Policy</a>
            </label>
          </div>
          {errors.terms && (
            <p className="text-xs text-white font-semibold">⚠ {errors.terms.message}</p>
          )}

          {showErrorBanner && (
            <div
              ref={errorBannerRef}
              role="alert"
              aria-live="assertive"
              className="rounded-xl border-4 border-red-600 bg-white p-4 shadow-lg"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="h-7 w-7 shrink-0 text-red-600" />
                <div className="min-w-0">
                  <p className="text-base font-extrabold text-red-700">
                    {error ? 'We could not create your account' : 'Please fix the following to continue'}
                  </p>
                  {error ? (
                    <p className="mt-1 text-sm font-medium text-gray-900">{error}</p>
                  ) : (
                    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm font-medium text-gray-900">
                      {fieldErrors.map((msg) => <li key={msg}>{msg}</li>)}
                    </ul>
                  )}
                  {['PHONE_EXISTS', 'EMAIL_EXISTS', 'USER_EXISTS'].includes(errorCode) && (
                    <Link
                      to="/login"
                      className="mt-3 inline-block rounded-md bg-red-600 px-4 py-2 text-sm font-bold text-white hover:bg-red-700"
                    >
                      Go to Sign In
                    </Link>
                  )}
                </div>
              </div>
            </div>
          )}

          <Button
            type="submit"
            className="w-full bg-white text-primary font-bold hover:bg-white/90"
            disabled={loading}
          >
            {loading && <Spinner size="sm" className="mr-2" />}
            Create Account
          </Button>
        </form>
      </div>

      <div className="mt-8 text-center">
        <img src="/tafuta-logo.png" alt="Tafuta" className="h-6 mx-auto opacity-40" />
        <p className="text-xs text-muted-foreground/60 mt-2">eBiashara Rahisi Ltd</p>
      </div>
    </div>
  );
}
