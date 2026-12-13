import type { RequestHandler } from 'express';

/** Publish only the Android signing certificates explicitly trusted by this installation. */
export function androidAppLinks(configuredFingerprints: string | undefined): RequestHandler {
  const fingerprints = [
    ...new Set(
      (configuredFingerprints ?? '')
        .split(',')
        .map((v) => v.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  if (fingerprints.some((v) => !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(v))) {
    throw new Error(
      'CHINTU_ANDROID_CERT_SHA256 must contain comma-separated SHA-256 certificate fingerprints.',
    );
  }
  const statements = fingerprints.length
    ? [
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.dentnode.chintu',
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ]
    : [];
  return (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').json(statements);
  };
}
