/**
 * Evidence files in S3-compatible storage (MinIO in Docker Compose; ADR 0018, build plan slice 2.7). Screenshots
 * and transcripts are uploaded when a step is stored; the database keeps only their key, and the API hands out
 * short-lived signed download links.
 */
import { CreateBucketCommand, GetObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ACTION_LOG_TYPE, BINARY_EVIDENCE, PERF_SUMMARY_TYPE, USSD_SESSION_TYPE, type Evidence } from '@chainwright/engine';

export interface ArtifactSettings {
  /** Where this process reaches the storage, for example http://minio:9000. */
  endpoint: string;
  /** Where people's browsers reach it, used in download links. Defaults to `endpoint`. */
  publicEndpoint: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  /** How long a download link works, in seconds. */
  linkSeconds: number;
}

export interface ArtifactLink {
  url: string;
  expiresAt: string;
}

export interface ArtifactStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** A signed link that downloads the file until it expires. */
  link(key: string, contentType?: string): Promise<ArtifactLink>;
}

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

/**
 * Reads CW_ARTIFACTS_* settings. Returns no settings when CW_ARTIFACTS_ENDPOINT is not set (evidence files are then
 * not kept), and a plain message for each setting that is missing or wrong.
 */
export function readArtifactSettings(env: Env): { settings?: ArtifactSettings; problems: string[] } {
  const endpoint = read(env, 'CW_ARTIFACTS_ENDPOINT');
  if (endpoint === undefined) return { problems: [] };
  const problems: string[] = [];
  const url = (name: string, value: string): void => {
    let parsed: URL | undefined;
    try {
      parsed = new URL(value);
    } catch {
      parsed = undefined;
    }
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      problems.push(`${name} is "${value}"; set it to an http:// or https:// address such as http://minio:9000.`);
    } else if (parsed.username || parsed.password) {
      problems.push(`${name} must not contain a user name or password; set CW_ARTIFACTS_ACCESS_KEY and CW_ARTIFACTS_SECRET_KEY instead.`);
    }
  };
  url('CW_ARTIFACTS_ENDPOINT', endpoint);
  const publicSetting = read(env, 'CW_ARTIFACTS_PUBLIC_ENDPOINT');
  if (publicSetting !== undefined) url('CW_ARTIFACTS_PUBLIC_ENDPOINT', publicSetting);
  const publicEndpoint = publicSetting ?? endpoint;
  const accessKey = read(env, 'CW_ARTIFACTS_ACCESS_KEY');
  const secretKey = env['CW_ARTIFACTS_SECRET_KEY'];
  if (accessKey === undefined) problems.push('CW_ARTIFACTS_ACCESS_KEY is not set. Set it to the storage access key (the MinIO user in Docker Compose).');
  if (secretKey === undefined || secretKey === '') problems.push('CW_ARTIFACTS_SECRET_KEY is not set. Set it to the secret key for CW_ARTIFACTS_ACCESS_KEY.');
  const bucket = read(env, 'CW_ARTIFACTS_BUCKET') ?? 'chainwright-evidence';
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    problems.push(`CW_ARTIFACTS_BUCKET is "${bucket}"; use 3 to 63 lowercase letters, digits, dots and dashes.`);
  }
  const seconds = Number(read(env, 'CW_ARTIFACTS_LINK_SECONDS') ?? '900');
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 604_800) {
    problems.push(`CW_ARTIFACTS_LINK_SECONDS is "${read(env, 'CW_ARTIFACTS_LINK_SECONDS')}"; set it to a number of seconds from 60 to 604800 (7 days).`);
  }
  if (problems.length > 0) return { problems };
  return {
    settings: {
      endpoint,
      publicEndpoint,
      bucket,
      region: read(env, 'CW_ARTIFACTS_REGION') ?? 'us-east-1',
      accessKey: accessKey ?? '',
      secretKey: secretKey ?? '',
      linkSeconds: seconds,
    },
    problems,
  };
}

/** Evidence files in an S3-compatible bucket. The bucket is created on first use when it does not exist. */
export class S3ArtifactStore implements ArtifactStore {
  private readonly client: S3Client;
  private readonly signer: S3Client;
  private bucketReady = false;

  constructor(private readonly settings: ArtifactSettings) {
    const common = {
      region: settings.region,
      credentials: { accessKeyId: settings.accessKey, secretAccessKey: settings.secretKey },
      forcePathStyle: true,
    };
    this.client = new S3Client({ ...common, endpoint: settings.endpoint });
    // Links are signed for the address browsers use; signing needs no connection.
    this.signer = new S3Client({ ...common, endpoint: settings.publicEndpoint });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    const send = (): Promise<unknown> =>
      this.client.send(new PutObjectCommand({ Bucket: this.settings.bucket, Key: key, Body: body, ContentType: contentType }));
    try {
      await send();
    } catch (e) {
      if (this.bucketReady || !(e instanceof S3ServiceException && e.name === 'NoSuchBucket')) throw e;
      await this.createBucket();
      await send();
    }
    this.bucketReady = true;
  }

  async link(key: string, contentType?: string): Promise<ArtifactLink> {
    const expiresAt = new Date(Date.now() + this.settings.linkSeconds * 1000).toISOString();
    const command = new GetObjectCommand({ Bucket: this.settings.bucket, Key: key, ...(contentType ? { ResponseContentType: contentType } : {}) });
    const url = await getSignedUrl(this.signer, command, { expiresIn: this.settings.linkSeconds });
    return { url, expiresAt };
  }

  private async createBucket(): Promise<void> {
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.settings.bucket }));
    } catch (e) {
      // Another process created it first.
      if (!(e instanceof S3ServiceException && (e.name === 'BucketAlreadyOwnedByYou' || e.name === 'BucketAlreadyExists'))) throw e;
    }
    this.bucketReady = true;
  }

  destroy(): void {
    this.client.destroy();
    this.signer.destroy();
  }
}

/** Evidence kinds kept as files when artifact storage is set up. */
const FILE_KINDS: ReadonlySet<string> = new Set(['screenshot', 'transcript', ...BINARY_EVIDENCE]);
/** Transcripts with these content types stay inline: USSD sessions, action logs and load test summaries are short, and the run page shows them. */
const INLINE_TYPES: ReadonlySet<string> = new Set([USSD_SESSION_TYPE, ACTION_LOG_TYPE, PERF_SUMMARY_TYPE]);

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'text/plain': 'txt',
  'application/json': 'json',
  'video/webm': 'webm',
  'application/zip': 'zip',
};

const DEFAULT_TYPES: Record<string, string> = { screenshot: 'image/png', video: 'video/webm', trace: 'application/zip' };

/** The content type of a file evidence entry: its own, else the usual one for its kind. */
export function fileContentType(e: Pick<Evidence, 'kind' | 'contentType'>): string {
  return e.contentType ?? DEFAULT_TYPES[e.kind] ?? 'text/plain';
}

/** What a file kind is called in messages. */
const NAMES: Record<string, string> = { screenshot: 'screenshot', video: 'browser video', trace: 'Playwright trace' };

/** Why a binary file is not kept, when there is no evidence storage. */
export function withoutStorage(kind: string): string {
  return kind === 'screenshot'
    ? 'Screenshots are kept only when evidence storage is set up (CW_ARTIFACTS_ENDPOINT).'
    : 'Browser videos and traces are kept only when evidence storage is set up (CW_ARTIFACTS_ENDPOINT).';
}

/** A stored evidence entry: the engine's evidence, with files replaced by their key (`artifact`). */
export type StoredEvidence = Record<string, unknown>;

/**
 * Evidence as stored in run_steps and run_recordings. With a store, screenshots, transcripts, videos and traces are
 * uploaded under `prefix` and kept as `{ artifact: { key, bytes } }`; without one, binary files are left out (their
 * content would be too large) and transcripts stay inline. An upload that fails leaves that file out with a message;
 * the step result stands.
 */
export async function storeEvidence(evidence: Evidence[], store: ArtifactStore | undefined, prefix: string): Promise<StoredEvidence[]> {
  return await Promise.all(
    evidence.map(async (e, index): Promise<StoredEvidence> => {
      if (!FILE_KINDS.has(e.kind) || (e.contentType !== undefined && INLINE_TYPES.has(e.contentType))) return { ...e };
      const binary = BINARY_EVIDENCE.has(e.kind);
      const contentType = fileContentType(e);
      const base = { kind: e.kind, label: e.label, contentType, content: '' };
      if (!store) return binary ? { ...base, omitted: withoutStorage(e.kind) } : { ...e };
      const body = binary ? Buffer.from(e.content, 'base64') : Buffer.from(e.content, 'utf8');
      const key = `${prefix}/${index + 1}-${e.kind}.${EXTENSIONS[contentType] ?? 'bin'}`;
      try {
        await store.put(key, body, contentType);
        return { ...base, artifact: { key, bytes: body.length } };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return binary
          ? { ...base, omitted: `This ${NAMES[e.kind] ?? e.kind} could not be stored: ${reason}` }
          : { ...e, note: `This transcript could not be stored as a file, so it is kept inline: ${reason}` };
      }
    }),
  );
}

/**
 * Adds a short-lived download link (`download: { url, expiresAt }`) to every stored evidence file. Without a
 * store, files get `download: null` and a message saying how to turn storage on.
 */
export async function withDownloadLinks(evidence: unknown, store: ArtifactStore | undefined): Promise<unknown> {
  if (!Array.isArray(evidence)) return evidence;
  return await Promise.all(
    evidence.map(async (entry: unknown) => {
      if (typeof entry !== 'object' || entry === null) return entry;
      const artifact = (entry as { artifact?: { key?: unknown } }).artifact;
      if (typeof artifact?.key !== 'string') return entry;
      if (!store) {
        return { ...entry, download: null, omitted: 'This API has no evidence storage settings (CW_ARTIFACTS_ENDPOINT), so it cannot link to the file.' };
      }
      const contentType = (entry as { contentType?: unknown }).contentType;
      return { ...entry, download: await store.link(artifact.key, typeof contentType === 'string' ? contentType : undefined) };
    }),
  );
}
