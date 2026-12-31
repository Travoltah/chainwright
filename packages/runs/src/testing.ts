/**
 * Test helpers (imported as @chainwright/runs/testing, never by the services themselves).
 *
 * A stand-in AWS Secrets Manager: it answers GetSecretValue for the secrets it is given, and only for requests signed
 * with AWS Signature Version 4 by the expected credentials, which it checks itself.
 */
import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SecretsManagerStandIn {
  /** For CW_AWS_SECRETS_ENDPOINT. */
  endpoint: string;
  /** The credentials requests must be signed with. */
  credentials: { accessKeyId: string; secretAccessKey: string };
  /** Each request the stand-in accepted: the secret asked for and the signing scope. */
  requests: Array<{ secretId: string; scope: string }>;
  close(): Promise<void>;
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();

/**
 * Checks a request's SigV4 signature; returns the signing scope, or why it is not signed correctly. Follows the
 * published algorithm: canonical request, string to sign, then the HMAC key chain from the secret key.
 */
export function checkSigV4(req: IncomingMessage, body: Buffer, credentials: SecretsManagerStandIn['credentials'], service: string): { scope: string } | { problem: string } {
  const auth = req.headers['authorization'] ?? '';
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
  if (!m) return { problem: `no SigV4 Authorization header (got "${auth}")` };
  const [, keyId, date, region, signedService, signedHeaders, signature] = m as unknown as [string, string, string, string, string, string, string];
  if (keyId !== credentials.accessKeyId) return { problem: `signed by the key ${keyId}` };
  if (signedService !== service) return { problem: `signed for the service ${signedService}` };
  const amzDate = String(req.headers['x-amz-date'] ?? '');
  if (!amzDate.startsWith(date)) return { problem: 'x-amz-date does not match the credential scope' };
  const names = signedHeaders.split(';');
  for (const required of ['host', 'x-amz-date']) if (!names.includes(required)) return { problem: `the header ${required} is not signed` };
  const url = new URL(req.url ?? '/', 'http://stand-in');
  const query = [...url.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).sort().join('&');
  const headers = names.map((name) => `${name}:${String(req.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
  const canonical = [req.method, url.pathname, query, headers, signedHeaders, sha256(body)].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), region), service), 'aws4_request');
  if (createHmac('sha256', key).update(toSign).digest('hex') !== signature) return { problem: 'the signature does not match' };
  return { scope };
}

/** Starts a stand-in Secrets Manager on 127.0.0.1 holding these secrets (name to SecretString). */
export async function startSecretsManagerStandIn(secrets: Record<string, string>): Promise<SecretsManagerStandIn> {
  const credentials = { accessKeyId: 'stand-in-key-id', secretAccessKey: 'stand-in-secret-key' };
  const requests: SecretsManagerStandIn['requests'] = [];
  const answer = (res: ServerResponse, status: number, body: object, type?: string): void => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/x-amz-json-1.1');
    if (type) res.setHeader('x-amzn-errortype', type);
    res.end(JSON.stringify(type ? { __type: type, message: (body as { message?: string }).message } : body));
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const signed = checkSigV4(req, body, credentials, 'secretsmanager');
      if ('problem' in signed) return answer(res, 403, { message: `The request is not signed correctly: ${signed.problem}.` }, 'InvalidSignatureException');
      if (req.headers['x-amz-target'] !== 'secretsmanager.GetSecretValue') {
        return answer(res, 400, { message: `The stand-in only answers GetSecretValue, not ${String(req.headers['x-amz-target'])}.` }, 'InvalidRequestException');
      }
      const secretId = String((JSON.parse(body.toString() || '{}') as { SecretId?: unknown }).SecretId ?? '');
      const value = secrets[secretId];
      if (value === undefined) return answer(res, 400, { message: "Secrets Manager can't find the specified secret." }, 'ResourceNotFoundException');
      requests.push({ secretId, scope: signed.scope });
      answer(res, 200, { ARN: `arn:aws:secretsmanager:us-east-1:000000000000:secret:${secretId}`, Name: secretId, SecretString: value, VersionId: 'stand-in' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credentials,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
