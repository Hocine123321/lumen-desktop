import { z } from 'zod';

export const updateArtifactSchema = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(['appimage', 'deb']),
  arch: z.string().min(1).max(20),
  url: z.string().url().max(1000),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sha512: z.string().regex(/^[a-f0-9]{128}$/),
  signature: z.string().min(1).max(500)
});

export const updateManifestSignatureSchema = z.object({
  algorithm: z.literal('ed25519'),
  keyId: z.string().min(1).max(100),
  publicKeyPem: z.string().min(1).max(4000),
  signature: z.string().min(1).max(500)
});

export const updateManifestSchema = z.object({
  schemaVersion: z.literal(1),
  channel: z.enum(['stable', 'beta']),
  version: z.string().min(1).max(60),
  tag: z.string().min(1).max(80),
  publishedAt: z.string().min(1).max(60),
  rolloutPercent: z.number().int().min(0).max(100),
  rollback: z.boolean(),
  notes: z.string().max(4000),
  artifactPublicKeyPem: z.string().min(1).max(4000),
  artifactKeyId: z.string().min(1).max(100),
  artifacts: z.array(updateArtifactSchema).min(1).max(10),
  manifestSignature: updateManifestSignatureSchema
});
