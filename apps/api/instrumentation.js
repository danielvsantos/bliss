export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Validate environment variables early
    const { validateEnv } = await import('./utils/validateEnv.js');
    validateEnv();

    // Logs the SHA-256 prefix of the loaded ENCRYPTION_SECRET (never the secret
    // itself) so an operator can confirm which key a running instance has
    // picked up during a rotation. See docs/guides/key-rotation.md §2.
    const { keyFingerprint } = await import('./utils/encryption.js');
    console.log('[env] ENCRYPTION_SECRET fingerprint:', keyFingerprint());

    // Sentry must be initialized before OTEL so it can instrument spans
    const { init, prismaIntegration } = await import('@sentry/nextjs');
    const { scrubEvent } = await import('./utils/sentryScrub.js');
    init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.NODE_ENV,
      tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,
      integrations: [prismaIntegration()],
      // Strips HTTP client envelopes (axios `config.data`/`config.headers`) and
      // denylisted keys — Prisma errors embed *decrypted* transaction fields
      // because encryption is middleware. See packages/shared/src/sentryScrub.js.
      beforeSend: scrubEvent,
    });

    // OpenTelemetry — only active when a collector endpoint is configured
    const { NodeSDK } = await import('@opentelemetry/sdk-node');
    const { getNodeAutoInstrumentations } = await import('@opentelemetry/auto-instrumentations-node');
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-http');

    const sdk = new NodeSDK({
      traceExporter: process.env.OTEL_EXPORTER_OTLP_ENDPOINT
        ? new OTLPTraceExporter()
        : undefined,
      instrumentations: [getNodeAutoInstrumentations()],
    });
    sdk.start();

    // Claim mode (#162): an instance that already has workspaces is recorded as
    // claimed now, so it stays closed even if they are all deleted before the
    // next sign-up attempt. A failure must not stop startup: every sign-up
    // repeats the check and refuses when it cannot be made.
    try {
      const { recordExistingInstance } = await import('./services/signupGate.service.js');
      await recordExistingInstance();
    } catch (error) {
      console.error('[signup] could not record the instance claim state:', error?.code ?? error?.name);
      const { captureException } = await import('@sentry/nextjs');
      captureException(error);
    }
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    const { init } = await import('@sentry/nextjs');
    const { scrubEvent } = await import('./utils/sentryScrub.js');
    init({
      dsn: process.env.SENTRY_DSN,
      tracesSampleRate: 0.2,
      beforeSend: scrubEvent,
    });
  }
}

// Captures errors thrown in Server Components and server actions (Next.js 15+)
export async function onRequestError(err, request, context) {
  const { captureRequestError } = await import('@sentry/nextjs');
  await captureRequestError(err, request, context);
}
