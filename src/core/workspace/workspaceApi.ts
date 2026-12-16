// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import {
  PlatformException,
  type PlatformHttpClient,
  PlatformProtocolHeader,
  encodePath,
  encodeQueryValue,
  expectArray,
  expectNonEmptyString,
  expectOptionalNullableString,
  expectRecord,
} from '../platform/index.js';

/** A validated path inside one platform project. Rejects anything that can escape or alias the project root. */
export class DocumentRef {
  constructor(
    public readonly projectId: string,
    public readonly path: string,
  ) {
    if (!projectId.trim()) {
      throw new Error('Project id is required.');
    }
    if (!path.split('/').every(DocumentRef.isValidSegment)) {
      throw new Error(`Invalid project path: ${path}`);
    }
    Object.freeze(this);
  }

  static isValidSegment(segment: string): boolean {
    return (
      segment.length > 0 &&
      segment !== '.' &&
      segment !== '..' &&
      !segment.includes('/') &&
      !segment.includes('\\') &&
      !segment.includes('\u0000')
    );
  }

  get name(): string {
    const idx = this.path.lastIndexOf('/');
    return idx >= 0 ? this.path.slice(idx + 1) : this.path;
  }
}

export type EntryKind = 'file' | 'directory';
export type EntrySource = 'current' | 'global';

export interface TreeEntry {
  readonly path: string;
  readonly kind: EntryKind;
  readonly source: EntrySource;
  readonly hidden?: boolean;
  readonly readonly?: boolean;
  readonly etag?: string | null;
}

export function isTreeEntryReadOnly(entry: TreeEntry): boolean {
  return Boolean(entry.readonly) || entry.source === 'global';
}

export class WorkspaceTree {
  constructor(
    public readonly projectId: string,
    public readonly revision: string,
    public readonly entries: readonly TreeEntry[],
  ) {}

  entry(projectPath: string): TreeEntry | undefined {
    return this.entries.find((item) => item.path === projectPath);
  }
}

export interface FileContent {
  readonly bytes: Buffer;
  readonly etag?: string;
}

/** A file type the platform creates from a template. Extension includes the leading dot, such as `.ent.csv`. */
export interface FileTemplate {
  readonly label: string;
  readonly extension: string;
}

interface TemplateListResponse {
  templates: FileTemplate[];
}

interface CreatedFileResponse {
  path: string;
}

function decodeTreeEntry(raw: unknown): TreeEntry {
  const obj = expectRecord(raw, 'workspace tree entry');
  const entryPath = expectNonEmptyString(obj.path, 'tree entry path');
  const kind = obj.kind;
  if (kind !== 'file' && kind !== 'directory') {
    throw new Error(`Invalid tree entry kind: ${String(kind)}`);
  }
  const source = obj.source;
  if (source !== 'current' && source !== 'global') {
    throw new Error(`Invalid tree entry source: ${String(source)}`);
  }
  if (obj.hidden !== undefined && typeof obj.hidden !== 'boolean') {
    throw new Error('Invalid tree entry hidden flag.');
  }
  if (obj.readonly !== undefined && typeof obj.readonly !== 'boolean') {
    throw new Error('Invalid tree entry readonly flag.');
  }
  return {
    path: entryPath,
    kind,
    source,
    hidden: obj.hidden,
    readonly: obj.readonly,
    etag: expectOptionalNullableString(obj.etag, 'tree entry etag'),
  };
}

/** First-party workspace routes; ETag and lock generation fence every change to an existing file. */
export interface ProjectAccessInfo {
  readonly canEdit: boolean;
  readonly role: string | null;
}

export class WorkspaceApi {
  readonly #http: PlatformHttpClient;

  constructor(http: PlatformHttpClient) {
    this.#http = http;
  }

  /** Returns whether the signed-in user has permission to edit files in the project and their role. */
  async access(projectId: string): Promise<ProjectAccessInfo> {
    try {
      const raw = expectRecord(
        await this.#http.getJson<unknown>(`/api/v2/projects/${encodePath(projectId)}/access`),
        'project access response',
      );
      const role = expectOptionalNullableString(raw.role, 'project access role') ?? null;
      if (Array.isArray(raw.actions)) {
        return { canEdit: raw.actions.includes('file.edit'), role };
      }
      const actions = expectRecord(raw.actions, 'project access actions');
      return { canEdit: actions['file.edit'] === true, role };
    } catch (error) {
      if (error instanceof PlatformException && error.status === 404) {
        return { canEdit: true, role: null };
      }
      throw error;
    }
  }

  /** Returns whether the signed-in user has permission to edit files in the project. */
  async canEdit(projectId: string): Promise<boolean> {
    return (await this.access(projectId)).canEdit;
  }

  async tree(projectId: string): Promise<WorkspaceTree> {
    const raw = expectRecord(
      await this.#http.getJson<unknown>(`${this.base(projectId)}/tree`),
      'workspace tree response',
    );
    const returnedProjectId = expectNonEmptyString(raw.project_id, 'workspace tree project_id');
    if (returnedProjectId !== projectId) {
      throw new Error('The platform returned the tree of another project.');
    }
    const revision = expectNonEmptyString(raw.revision, 'workspace tree revision');
    const rawEntries = expectArray(raw.entries, 'workspace tree entries');
    return new WorkspaceTree(returnedProjectId, revision, rawEntries.map(decodeTreeEntry));
  }

  async read(ref: DocumentRef): Promise<FileContent> {
    const response = await this.#http.send('GET', `${this.base(ref.projectId)}/files/${encodePath(ref.path)}`);
    // The platform returns file content as MIME base64 text.
    const bytes = Buffer.from(response.body.replace(/\s+/g, ''), 'base64');
    return { bytes, etag: response.header(PlatformProtocolHeader.ETAG) };
  }

  async create(ref: DocumentRef, bytes: Uint8Array): Promise<void> {
    await this.#http.send(
      'PUT',
      `${this.base(ref.projectId)}/files/${encodePath(ref.path)}`,
      { kind: 'multipart', fileName: ref.name, bytes },
      { [PlatformProtocolHeader.IF_NONE_MATCH]: '*' },
    );
  }

  async templates(projectId: string): Promise<FileTemplate[]> {
    const response = await this.#http.getJson<TemplateListResponse>(`${this.base(projectId)}/templates`);
    return response.templates;
  }

  /** Creates a file from a platform template without overwriting an existing one. Returns the chosen project path. */
  async createFromTemplate(projectId: string, dir: string, name: string, extension: string): Promise<string> {
    const response = await this.#http.send(
      'POST',
      `${this.base(projectId)}/files/from-template`,
      {
        kind: 'json',
        text: JSON.stringify({
          file_extension: extension,
          file_name: name,
          file_dir: dir,
        }),
      },
      { [PlatformProtocolHeader.IF_NONE_MATCH]: '*' },
    );
    const created = JSON.parse(response.body) as CreatedFileResponse;
    return created.path;
  }

  async update(ref: DocumentRef, bytes: Uint8Array, etag: string, lockGeneration: string): Promise<void> {
    await this.#http.send(
      'PUT',
      `${this.base(ref.projectId)}/files/${encodePath(ref.path)}`,
      { kind: 'multipart', fileName: ref.name, bytes },
      {
        [PlatformProtocolHeader.IF_MATCH]: etag,
        [PlatformProtocolHeader.LOCK_GENERATION]: lockGeneration,
      },
    );
  }

  async deleteFile(ref: DocumentRef, etag: string, lockGeneration: string): Promise<void> {
    await this.#http.send(
      'DELETE',
      `${this.base(ref.projectId)}/entries/${encodePath(ref.path)}?kind=file`,
      undefined,
      {
        [PlatformProtocolHeader.IF_MATCH]: etag,
        [PlatformProtocolHeader.LOCK_GENERATION]: lockGeneration,
      },
    );
  }

  async moveFile(from: DocumentRef, to: DocumentRef, etag: string, lockGeneration: string): Promise<void> {
    await this.#http.send(
      'POST',
      `${this.base(from.projectId)}/entries/move`,
      {
        kind: 'json',
        text: JSON.stringify({
          source_path: from.path,
          destination_path: to.path,
          kind: 'file',
        }),
      },
      {
        [PlatformProtocolHeader.IF_MATCH]: etag,
        [PlatformProtocolHeader.LOCK_GENERATION]: lockGeneration,
      },
    );
  }

  async createDirectory(ref: DocumentRef): Promise<void> {
    await this.#http.send('PUT', `${this.base(ref.projectId)}/directories/${encodePath(ref.path)}`, {
      kind: 'json',
      text: '{}',
    });
  }

  async deleteDirectory(ref: DocumentRef): Promise<void> {
    await this.#http.send(
      'DELETE',
      `${this.base(ref.projectId)}/entries/${encodePath(ref.path)}?kind=directory&recursive=true`,
    );
  }

  async moveDirectory(from: DocumentRef, to: DocumentRef): Promise<void> {
    await this.#http.send('POST', `${this.base(from.projectId)}/entries/move`, {
      kind: 'json',
      text: JSON.stringify({
        source_path: from.path,
        destination_path: to.path,
        kind: 'directory',
      }),
    });
  }

  private base(projectId: string): string {
    return `/api/v2/projects/${encodeQueryValue(projectId)}/workspace`;
  }
}
